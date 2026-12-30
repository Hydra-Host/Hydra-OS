import {
  SUBOPT_RELAY_LINK_SELECTION,
  type SourceDrop,
  ZERO_IP,
  decodeIpSafe,
  optionIp,
  requestedIpHint,
} from './dhcp-engine-helpers.js';
import type { IngressInfo, SharedNetwork } from './dhcp-engine.types.js';
import { DHCPDISCOVER, DHCPREQUEST, OPT_RELAY_AGENT_INFO, OPT_REQUESTED_IP } from './dhcp-options.js';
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

// Kea shared-network selection order: link selection, giaddr (relay) → ciaddr (renew) → requested-IP → group
// allocation; null drops. A relayed packet selects only through a configured relay that sent it.
export function selectSubnetFor(
  request: DhcpMessage,
  ingress: IngressInfo | null,
  allSubnets: readonly Subnet[],
  sharedNetworks: readonly SharedNetwork[],
  sourceIp: string | null,
): SubnetSelection {
  if (request.giaddr !== ZERO_IP) {
    const relaySubnet = isRelayOf(allSubnets, request.giaddr, sourceIp ?? ZERO_IP)
      ? configuredRelaySubnet(allSubnets, request.giaddr)
      : null;
    if (relaySubnet === null) return { subnet: null };
    // RFC 3527: a relay whose giaddr is not on the client's link names that link in sub-option 5
    const relayInfo = request.options.get(OPT_RELAY_AGENT_INFO);
    for (let i = 0; relayInfo !== undefined && i + 2 <= relayInfo.length; i += 2 + relayInfo.readUInt8(i + 1)) {
      if (relayInfo[i] !== SUBOPT_RELAY_LINK_SELECTION || relayInfo[i + 1] !== 4 || i + 6 > relayInfo.length) continue;
      const linked = findSubnetByIp(allSubnets, decodeIpSafe(relayInfo.subarray(i + 2, i + 6)));
      if (linked !== null) return { subnet: linked };
    }
    return { subnet: relaySubnet };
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
    if (subnet.hasBindingForMac(mac) || subnet.offeredTo(mac) !== null) {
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

// The subnet whose IPAM relay address is `giaddr`; null when no served subnet names it.
export function configuredRelaySubnet(allSubnets: readonly Subnet[], giaddr: string): Subnet | null {
  return allSubnets.find((subnet) => subnet.config.relayAgentIp === giaddr) ?? null;
}

// True when `source` is a configured relay that stamped `giaddr`; any served subnet naming it counts, because a
// link-selecting relay is off the client link.
export function isRelayOf(allSubnets: readonly Subnet[], giaddr: string, source: string): boolean {
  return giaddr !== ZERO_IP && source === giaddr && configuredRelaySubnet(allSubnets, giaddr) !== null;
}

// A packet of a client that may have no address yet: from 0.0.0.0, from `address`, or through the relay.
export function isSentFromClientOrRelay(
  allSubnets: readonly Subnet[],
  giaddr: string,
  source: string | null,
  address: string,
): boolean {
  return source === null || source === ZERO_IP || source === address || isRelayOf(allSubnets, giaddr, source);
}

// Why a packet must not reach the engine. A direct DISCOVER or a REQUEST with option 50 must carry no ciaddr (RFC 2131),
// except on the PXE port, where a proxy REQUEST carries one; a null source passes for direct packets only.
export function screenSource(
  allSubnets: readonly Subnet[],
  request: DhcpMessage,
  sourceIp: string | null,
  onPxePort = false,
): SourceDrop | null {
  if (request.giaddr !== ZERO_IP) {
    if (configuredRelaySubnet(allSubnets, request.giaddr) === null) return 'relay-not-configured';
    return sourceIp === request.giaddr ? null : 'relay-source-mismatch';
  }
  const asksForAddress =
    request.messageType === DHCPDISCOVER || (request.messageType === DHCPREQUEST && requestedIpHint(request) !== null);
  if (!onPxePort && asksForAddress && request.ciaddr !== ZERO_IP) return 'unexpected-ciaddr';
  if (sourceIp === null || sourceIp === ZERO_IP) return null;
  return findSubnetByIp(allSubnets, sourceIp) === null ? 'source-outside-served' : null;
}
