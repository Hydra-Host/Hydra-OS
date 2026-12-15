// Synthetic `DeviceContext` builder shared by the firewall planner and apply-payload specs.
import { DeviceRole, InterfaceType, IpStatus, PrefixStatus, TagObjectType, ZoneNetworkType } from '@repo/database';
import type { DeviceContext } from '../../device-context/device-context.types';

export interface IpFix {
  id: string;
  address: string;
  /** Prefix id this IP resolves to (registered in prefixByIpId). */
  prefixId?: string;
  /** Defaults to ACTIVE. */
  status?: IpStatus;
}
export interface IfaceFix {
  name: string;
  type?: InterfaceType;
  /** MAC address; omit for MAC-less interfaces (e.g. a WireGuard overlay). */
  mac?: string | null;
  /** The management-only flag; VPC zone controllers set it on their real NIC ports too. */
  mgmtOnly?: boolean;
  ips?: IpFix[];
  /** Tag slugs assigned to this interface (e.g. 'oob-upstream'). */
  tags?: string[];
  /** Name of the bond row this interface is a member of. */
  lag?: string;
  /** Name of the row this interface is a sub-interface of. */
  parent?: string;
  /** Parent interface id of a VLAN sub-interface, as a facts-recorded VLAN row carries. */
  parentId?: string | null;
  /** The row carries a network-facts ledger mark. */
  recorded?: boolean;
}
export interface PrefixFix {
  id: string;
  cidr: string;
  /** prefixRole (IpamPrefixVlanRole) slug — drives all zone controller and VPC classification. */
  roleSlug?: string;
  vlanVid?: number;
  bonded?: boolean;
  /** Prefix.zoneId; the device's zone when omitted, as the context builder only loads prefixes of that zone. */
  zoneId?: string | null;
  /** A Gateway row on the prefix: `true` for a foreign address on it (the .254), or the gateway IP itself. */
  gateway?: boolean | string;
  /** Defaults to ACTIVE. */
  status?: PrefixStatus;
  /** Legacy `Prefix.role` value. */
  legacyRole?: string;
}
export interface L3Fix {
  id: string;
  address: string;
  routingPrefix: string;
  containingPrefixId: string;
}
export interface CtxFix {
  /** Device role; defaults to a zone controller (Bridge). */
  role?: DeviceRole;
  networkType?: ZoneNetworkType;
  /** Device.hubPathInterface; null when omitted. */
  hubPathInterface?: string | null;
  interfaces: IfaceFix[];
  prefixes?: PrefixFix[];
  l3RouteIps?: L3Fix[];
}

const DEVICE_ZONE = 'zone-1';

function gatewayAddress(p: PrefixFix): string {
  return typeof p.gateway === 'string' ? p.gateway : p.cidr.replace(/\.0\/\d+$/, '.254');
}

export function buildContext(fix: CtxFix): DeviceContext {
  const prefixObjs = (fix.prefixes ?? []).map(
    (p) =>
      ({
        id: p.id,
        prefix: p.cidr,
        organizationId: 'org-1',
        status: p.status ?? PrefixStatus.ACTIVE,
        role: p.legacyRole ?? null,
        zoneId: p.zoneId === undefined ? DEVICE_ZONE : p.zoneId,
        vlan: p.vlanVid
          ? { id: `vlan-${p.vlanVid}`, vid: p.vlanVid, name: `vlan${p.vlanVid}`, tagBridges: true, tagServers: false }
          : null,
        prefixRole: p.roleSlug ? { id: `role-${p.roleSlug}`, slug: p.roleSlug, name: p.roleSlug } : null,
        gateways: p.gateway
          ? [
              {
                id: `gw-${p.id}`,
                prefixId: p.id,
                gatewayIpId: `gwip-${p.id}`,
                vrfId: null,
                gatewayIp: { id: `gwip-${p.id}`, address: gatewayAddress(p) },
              },
            ]
          : [],
        bondParameters: p.bonded ? { mode: '802.3ad' } : null,
        vlanId: null,
        vrf: null,
      }) as unknown as DeviceContext['ipam']['prefixes'][number],
  );
  const prefixById = new Map(prefixObjs.map((p) => [p.id, p]));

  const prefixByIpId: DeviceContext['prefixByIpId'] = {};
  const tagAssignments: DeviceContext['tagAssignments'] = [];

  const idByName = new Map(fix.interfaces.map((iface, idx) => [iface.name, `iface-${idx}`]));
  const interfaces = fix.interfaces.map((iface, idx) => {
    const id = `iface-${idx}`;
    const ips = (iface.ips ?? []).map((ip) => {
      if (ip.prefixId) prefixByIpId[ip.id] = prefixById.get(ip.prefixId) ?? null;
      return { id: ip.id, address: ip.address, status: ip.status ?? IpStatus.ACTIVE, routingPrefix: null };
    });
    for (const slug of iface.tags ?? []) {
      tagAssignments.push({
        tagId: `tag-${slug}`,
        objectType: TagObjectType.INTERFACE,
        objectId: id,
        tag: { id: `tag-${slug}`, slug, name: slug },
      } as unknown as DeviceContext['tagAssignments'][number]);
    }
    return {
      id,
      name: iface.name,
      type: iface.type ?? InterfaceType.ETHERNET_1G,
      macAddress:
        iface.mac !== undefined
          ? iface.mac
          : iface.type === InterfaceType.VIRTUAL
            ? null
            : `aa:00:00:00:00:${idx.toString(16).padStart(2, '0')}`,
      mgmtOnly: iface.mgmtOnly ?? false,
      enabled: true,
      lagId: (iface.lag && idByName.get(iface.lag)) || null,
      parentId: iface.parentId ?? ((iface.parent && idByName.get(iface.parent)) || null),
      ipAddresses: ips,
    } as unknown as DeviceContext['device']['interfaces'][number];
  });

  const device = {
    id: 'device-1',
    name: 'zctrl-1',
    role: fix.role ?? DeviceRole.Bridge,
    hubPathInterface: fix.hubPathInterface ?? null,
    zoneId: DEVICE_ZONE,
    zone: { id: DEVICE_ZONE, networkType: fix.networkType ?? ZoneNetworkType.FLAT },
    interfaces,
  } as unknown as DeviceContext['device'];

  return {
    device,
    ipam: {
      prefixes: prefixObjs,
      gateways: [],
      vlans: [],
      vrfs: [],
      l3RouteIps: (fix.l3RouteIps ?? []) as unknown as DeviceContext['ipam']['l3RouteIps'],
      vrfPrefixes: [],
    },
    cabledInterfaceIds: interfaces.map((iface) => iface.id),
    networkFactInterfaceIds: interfaces.filter((_iface, idx) => fix.interfaces[idx]?.recorded).map((iface) => iface.id),
    tagAssignments,
    prefixByIpId,
  };
}
