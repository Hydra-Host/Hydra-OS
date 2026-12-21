import { SUBOPT_RELAY_LINK_SELECTION, ZERO_IP, decodeIpSafe, optionIp } from './dhcp-engine-helpers.js';
import type { IngressInfo, SharedNetwork } from './dhcp-engine.types.js';
import { DHCPDISCOVER, OPT_RELAY_AGENT_INFO, OPT_REQUESTED_IP } from './dhcp-options.js';
import type { DhcpMode } from './dhcp.config.js';
import type { DhcpMessage } from './protocol.js';
import type { Subnet } from './subnet.js';

/** groupHint is present only when the group-allocation path ran; it replaces the engine's pending hint. */
export interface SubnetSelection {
  subnet: Subnet | null;
  groupHint?: string | null;
}

export function subnetMode(subnet: Subnet, engineMode: DhcpMode): DhcpMode {
  return subnet.config.mode ?? engineMode;
}

// A client on a secondary interface selects us by that subnet's opt-54, so any of our
// per-subnet server-ids (or the global primary) must match.
export function isOwnServerId(allSubnets: readonly Subnet[], ip: string, primaryServerId: string): boolean {
  if (ip === primaryServerId) return true;
  return allSubnets.some((s) => s.config.serverId !== '' && s.config.serverId === ip);
}

// Advertise the subnet's own interface IP (global primary for relayed/empty subnets) so a
// secondary-interface client consistently sees — and echoes back — the IP it actually reached.
export function subnetServerId(subnet: Subnet, serverId: string): string {
  return subnet.config.serverId !== '' ? subnet.config.serverId : serverId;
}

// undefined allowlist = allow all; empty Set = deny all (fail-closed). PROXY-mode gate only.
export function proxyMacAllowed(subnet: Subnet, mac: string): boolean {
  const allowlist = subnet.config.proxyAllowedMacs;
  if (allowlist === undefined) return true;
  return allowlist.has(mac);
}

export function anySubnetServesPxeBoot(allSubnets: readonly Subnet[], engineMode: DhcpMode): boolean {
  return allSubnets.some(
    (s) =>
      subnetMode(s, engineMode) === 'PROXY' ||
      s.config.tftpServer !== '' ||
      s.config.bootfile !== '' ||
      s.config.bootfileByArch.size > 0,
  );
}

export function findSubnetByIp(
  allSubnets: readonly Subnet[],
  ip: string,
  filter: (subnet: Subnet) => boolean = () => true,
): Subnet | null {
  for (const subnet of allSubnets) {
    if (filter(subnet) && subnet.containsIp(ip)) return subnet;
  }
  return null;
}

// Kea shared-network selection order: link selection, giaddr (relay) → ciaddr (renew) → requested-IP →
// ingress-interface group allocation; null when nothing matches (drop).
export function selectSubnetFor(
  request: DhcpMessage,
  ingress: IngressInfo | null,
  allSubnets: readonly Subnet[],
  sharedNetworks: readonly SharedNetwork[],
): SubnetSelection {
  if (request.giaddr !== ZERO_IP) {
    // RFC 3527: a relay whose giaddr is not on the client's link names that link in sub-option 5
    const relayInfo = request.options.get(OPT_RELAY_AGENT_INFO);
    for (let i = 0; relayInfo !== undefined && i + 2 <= relayInfo.length; i += 2 + relayInfo.readUInt8(i + 1)) {
      if (relayInfo[i] !== SUBOPT_RELAY_LINK_SELECTION || relayInfo[i + 1] !== 4 || i + 6 > relayInfo.length) continue;
      const linked = findSubnetByIp(allSubnets, decodeIpSafe(relayInfo.subarray(i + 2, i + 6)));
      if (linked !== null) return { subnet: linked };
    }
    return {
      subnet:
        allSubnets.find((subnet) => subnet.config.relayAgentIp === request.giaddr) ??
        findSubnetByIp(allSubnets, request.giaddr, (subnet) => subnet.config.relayAgentIp === undefined),
    };
  }

  if (request.ciaddr !== ZERO_IP) {
    return { subnet: findSubnetByIp(allSubnets, request.ciaddr) };
  }

  const opt50 = optionIp(request, OPT_REQUESTED_IP);
  if (opt50 !== null) {
    const requested = findSubnetByIp(allSubnets, opt50);
    // a DISCOVER's requested IP is only a hint: one left over from a foreign lease falls through to the ingress group
    if (requested !== null || request.messageType !== DHCPDISCOVER) return { subnet: requested };
  }

  return groupAllocate(request.chaddr, ingress, sharedNetworks);
}

// Ambiguous broadcast DISCOVER: prefer the subnet already binding this MAC, else the
// first in the ingress interface's group with a free address.
function groupAllocate(
  mac: string,
  ingress: IngressInfo | null,
  sharedNetworks: readonly SharedNetwork[],
): SubnetSelection {
  let candidates: Subnet[] | null = null;
  if (ingress !== null) {
    const net = sharedNetworks.find((n) => n.interfaceKey === ingress.ifname);
    if (net !== undefined) candidates = net.subnets;
  }

  if (candidates === null || candidates.length === 0) {
    candidates = sharedNetworks.flatMap((n) => n.subnets);
  }
  // No candidate leaves the pending hint as it was.
  if (candidates.length === 0) return { subnet: null };

  for (const subnet of candidates) {
    if (subnet.hasBindingForMac(mac)) {
      return { subnet, groupHint: null };
    }
  }

  for (const subnet of candidates) {
    const freeAddr = subnet.nextFreePoolAddress();
    if (freeAddr !== null) {
      return { subnet, groupHint: freeAddr };
    }
  }

  // All subnets exhausted — return the first (NAK/drop logic handles it).
  return { subnet: candidates[0] ?? null, groupHint: null };
}
