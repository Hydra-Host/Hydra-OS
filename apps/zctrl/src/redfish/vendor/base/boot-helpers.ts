import { canonicalMac, isRecord } from '@repo/utils';

import { asString, type JsonRecord, logger, PropertyAccessError } from './base.js';
import type { RedfishBootHandler } from './boot.js';

const APP_CLASS = 'adapters-redfish';

async function fetchEthernetInterfaceMembers(
  handler: RedfishBootHandler,
  parentEndpoint: string,
): Promise<JsonRecord[] | null> {
  const parentResponse = await handler.fetch('GET', parentEndpoint, {});
  let ethernetInterfaceEndpoint = handler.extractString(parentResponse, 'EthernetInterfaces_@odata.id');
  if (ethernetInterfaceEndpoint === null) {
    logger.info('failed to determine the EthernetInterfaces endpoint', {
      jobId: handler.jobId,
      appClassName: APP_CLASS,
    });
    return null;
  }

  ethernetInterfaceEndpoint += '?$expand=*($levels=1)';
  const ethernetInterfaceResponse = await handler.fetch('GET', ethernetInterfaceEndpoint, {});
  const membersRaw = 'Members' in ethernetInterfaceResponse ? ethernetInterfaceResponse['Members'] : [];
  if (membersRaw === null) {
    throw new PropertyAccessError(`null is not iterable`);
  }
  if (!Array.isArray(membersRaw)) {
    throw new PropertyAccessError(`'${typeof membersRaw}' is not iterable`);
  }
  const members: JsonRecord[] = [];
  for (const iface of membersRaw) {
    if (!isRecord(iface)) {
      throw new PropertyAccessError(`cannot read property 'get' of ${typeof iface}`);
    }
    const link = stubMemberLink(iface);
    members.push(link === null ? iface : await handler.fetch('GET', link, {}));
  }
  return members;
}

// a BMC that ignores $expand (sushy is one) answers with link stubs; following each one is the Redfish-correct fallback
function stubMemberLink(iface: JsonRecord): string | null {
  if ('MACAddress' in iface || 'PermanentMACAddress' in iface) return null;
  const link = iface['@odata.id'];
  return typeof link === 'string' ? link : null;
}

export async function filterLinkUpEthernetInterfaces(
  handler: RedfishBootHandler,
  parentEndpoint: string,
): Promise<JsonRecord[]> {
  const members = await fetchEthernetInterfaceMembers(handler, parentEndpoint);
  return members === null ? [] : members.filter((iface) => asString(iface['LinkStatus']) === 'LinkUp');
}

const UNSET_MAC = '00:00:00:00:00:00';

// no link filter: a powered-off machine reports every link down, and the wait steps need its MACs before it boots
export async function collectEthernetInterfaceMacs(
  handler: RedfishBootHandler,
  parentEndpoint: string,
): Promise<string[]> {
  const members = await fetchEthernetInterfaceMembers(handler, parentEndpoint);
  const macs = new Set<string>();
  for (const iface of members ?? []) {
    for (const field of ['MACAddress', 'PermanentMACAddress']) {
      const raw = iface[field];
      const mac = typeof raw === 'string' ? canonicalMac(raw) : null;
      // skips an all-zero MAC, such as the Redfish host interface some BMCs list among the system's interfaces
      if (mac !== null && mac !== UNSET_MAC) macs.add(mac);
    }
  }
  return [...macs];
}

/** Deliberately not the vendor-profile default (which stays a no-op) so unmatched brands never get PXE PATCHes. */
export async function patchStandardPxeBootOverride(handler: RedfishBootHandler): Promise<void> {
  await handler.fetch('PATCH', handler.device.systemEndpoint, {
    Boot: {
      BootSourceOverrideTarget: 'Pxe',
      BootSourceOverrideEnabled: 'Continuous',
      BootSourceOverrideMode: 'UEFI',
    },
  });
}
