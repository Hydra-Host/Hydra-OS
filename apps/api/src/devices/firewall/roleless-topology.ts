// Roleless-fallback interface topology: which zone networks a device's own interfaces connect it to.
// Pure inference over the DeviceContext; it emits no firewall rule.

import { InterfaceType, IpStatus, PrefixStatus, TagObjectType } from '@repo/database';
import { intToIpv4, networkBase } from '@repo/utils';
import type { DeviceContext, DeviceWithRelations, PrefixWithRelations } from '../device-context/device-context.types';
import { extractMask, isEligibleInterface, ownHostIps, stripMask } from '../netplan/netplan-planner';

type DeviceInterface = DeviceWithRelations['interfaces'][number];

// mgmtOnly isn't excluded: VPC zone controllers flag their real NIC ports as mgmt, so only the ipmi name filter drops the BMC
/** Eligible (non-wt0/ipmi/virtual) interfaces. */
export function eligibleInterfaces(ctx: DeviceContext) {
  return ctx.device.interfaces.filter((iface) => isEligibleInterface(iface));
}

// based on the zone-controller agent's network-facts skip list, plus lxdbr and NetBird's wt<n>
const HOST_ONLY_NAME = /^(docker|veth|br-|cni|flannel|cali|vxlan|tun|tap|virbr|lxdbr|wt\d+$)/;

/** CIDR of the network an interface address is on, or null when the address has no valid IPv4 mask. */
function connectedNetwork(address: string): string | null {
  const mask = extractMask(address);
  const base = networkBase(address);
  return base === null || mask === '' ? null : `${intToIpv4(base)}/${mask}`;
}

/** The rows that back `seed`: its VLAN parent, its bond and the bond's members, and for a bond the rows sharing its
 * MAC. With `children`, also its VLAN sub-interfaces (not a parent's other sub-interfaces). */
function backingRowIds(ctx: DeviceContext, seed: DeviceInterface, children: boolean): Set<string> {
  const rows = ctx.device.interfaces;
  // row id -> whether its sub-interfaces were followed
  const seen = new Map<string, boolean>();
  const visit = (row: DeviceInterface, down: boolean): void => {
    const followed = seen.get(row.id);
    if (followed !== undefined && (followed || !down)) return;
    seen.set(row.id, down);
    for (const other of rows) {
      const related =
        other.id === row.parentId ||
        other.id === row.lagId ||
        other.lagId === row.id ||
        (row.type === InterfaceType.BOND && !!row.macAddress && other.macAddress === row.macAddress);
      if (related) visit(other, false);
      else if (down && other.parentId === row.id) visit(other, true);
    }
  };
  visit(seed, children);
  return new Set(seen.keys());
}

/** A kernel device the fallback keeps out: the rows that carry its addresses and its VLAN id (null when untagged). */
interface UplinkEndpoint {
  rowIds: Set<string>;
  vid: number | null;
}

function vlanIdOf(name: string): number | null {
  const suffix = /\.(\d{1,4})$/.exec(name)?.[1];
  return suffix ? Number(suffix) : null;
}

/** The hub-path device as rows, or null when the name maps to no physical row or to an unclear one. A VLAN maps to its
 * parent row; a bond to its members and, with no members, rows sharing its MAC. */
function hubPathEndpoint(ctx: DeviceContext): UplinkEndpoint | null {
  const name = ctx.device.hubPathInterface;
  if (!name) return null;
  const rows = ctx.device.interfaces;
  const byName = new Map(rows.map((row) => [row.name, row]));
  const vlanParent = /^(.+)\.\d{1,4}$/.exec(name)?.[1];
  const endpoint = byName.get(name) ?? (vlanParent ? byName.get(vlanParent) : undefined);
  if (!endpoint) return null;

  const ids = backingRowIds(ctx, endpoint, false);
  // the guard looks at the base row: a VLAN row over a bond is judged by the bond
  const base = rows.find((row) => row.id === endpoint.parentId) ?? endpoint;
  const holdsIp = base.ipAddresses.some((ip) => ip.status !== IpStatus.DEPRECATED);
  // a bond with no member, no shared MAC and no address of its own leaves the row holding its address unknown
  if (base.type === InterfaceType.BOND && backingRowIds(ctx, base, false).size === 1 && !holdsIp) return null;
  // a tunnel, overlay or container device carries no server network, so a hub path on one maps to no uplink
  const physical = eligibleInterfaces(ctx).some((row) => ids.has(row.id) && !HOST_ONLY_NAME.test(row.name));
  return physical ? { rowIds: ids, vid: vlanIdOf(name) } : null;
}

/** Each oob or oob-upstream tag as an endpoint; a tag on a VLAN row (a VIRTUAL row with a parent) carries its VLAN id. */
function oobEndpoints(ctx: DeviceContext): UplinkEndpoint[] {
  const tagged = new Set(
    ctx.tagAssignments
      .filter((a) => a.objectType === TagObjectType.INTERFACE && ['oob', 'oob-upstream'].includes(a.tag.slug))
      .map((a) => a.objectId),
  );
  return ctx.device.interfaces
    .filter((row) => tagged.has(row.id) && (isEligibleInterface(row) || row.parentId))
    .map((row) => ({ rowIds: backingRowIds(ctx, row, true), vid: vlanIdOf(row.name) }));
}

type UplinkVerdict = 'uplink' | 'other' | 'ambiguous';

/** Whether a prefix on a carrier row is the endpoint's own network, told apart by VLAN id. A trunk carries other
 * VLANs too: those stay candidates, and a layout that cannot be separated is ambiguous. */
function uplinkVerdict(
  ctx: DeviceContext,
  endpoints: UplinkEndpoint[],
  iface: DeviceInterface,
  prefix: PrefixWithRelations | null,
): UplinkVerdict {
  let verdict: UplinkVerdict = 'other';
  for (const endpoint of endpoints.filter((e) => e.rowIds.has(iface.id))) {
    let each: UplinkVerdict;
    if (endpoint.vid === null || !prefix) each = holdsSeveral(ctx, endpoint) ? 'ambiguous' : 'uplink';
    else each = !prefix.vlan ? 'ambiguous' : prefix.vlan.vid === endpoint.vid ? 'uplink' : 'other';
    if (each === 'ambiguous') return 'ambiguous';
    if (each === 'uplink') verdict = 'uplink';
  }
  return verdict;
}

/** Whether the endpoint's rows together hold more than one distinct live prefix (or unresolved address). */
function holdsSeveral(ctx: DeviceContext, endpoint: UplinkEndpoint): boolean {
  const held = ctx.device.interfaces
    .filter((row) => endpoint.rowIds.has(row.id))
    .flatMap((row) => row.ipAddresses)
    .filter((ip) => ip.status !== IpStatus.DEPRECATED)
    .map((ip) => ctx.prefixByIpId[ip.id]?.id ?? ip.id);
  return new Set(held).size > 1;
}

/** Fallback zone networks: connected, roleless, on server-facing interfaces. All or nothing; an unclear hub path,
 * gateway or classification yields nothing. */
export function deriveRolelessZonePrefixes(ctx: DeviceContext): PrefixWithRelations[] {
  const zoneId = ctx.device.zoneId;
  const hubPath = hubPathEndpoint(ctx);
  if (!zoneId || !hubPath) return [];

  const endpoints = [hubPath, ...oobEndpoints(ctx)];
  // netplan renders every status but DEPRECATED, so a gateway on any other address is the device itself
  const ownIps = ownHostIps(ctx, { ipv4Only: false, skipDeprecated: true });
  const interfaces = eligibleInterfaces(ctx);

  // a network that is an endpoint's own, or on a host-only device, stays out wherever else it appears
  const excluded = new Set<string>();
  for (const iface of interfaces) {
    const hostOnly = HOST_ONLY_NAME.test(iface.name);
    for (const ip of iface.ipAddresses) {
      const prefix = ctx.prefixByIpId[ip.id];
      if (hostOnly) {
        if (prefix) excluded.add(prefix.id);
        continue;
      }
      const verdict = uplinkVerdict(ctx, endpoints, iface, prefix);
      // a DEPRECATED address still rules its network out (a re-IP), but never refuses
      if (verdict === 'ambiguous' && ip.status !== IpStatus.DEPRECATED) return [];
      if (verdict === 'uplink' && prefix) excluded.add(prefix.id);
    }
  }

  const selected = new Map<string, PrefixWithRelations>();
  for (const iface of interfaces.filter((i) => !HOST_ONLY_NAME.test(i.name))) {
    for (const ip of iface.ipAddresses) {
      // netplan renders every status but DEPRECATED, so RESERVED and DHCP addresses count as live
      if (ip.status === IpStatus.DEPRECATED) continue;
      const prefix = ctx.prefixByIpId[ip.id];
      if (!prefix) {
        // no prefix at all: skipping it would leave that network without an allow while the rest builds
        if (uplinkVerdict(ctx, endpoints, iface, null) === 'uplink') continue;
        return [];
      }
      if (excluded.has(prefix.id)) continue;
      const verdict = classifyRolelessPrefix(prefix, ip.address, zoneId);
      if (verdict === 'ambiguous') return [];
      if (verdict === 'skip') continue;
      // a gateway beyond the device is a route out of the zone, and which network it serves is not known here
      if (prefix.gateways.some((gateway) => !ownIps.has(stripMask(gateway.gatewayIp.address)))) return [];
      selected.set(prefix.id, prefix);
    }
  }
  return [...selected.values()];
}

/** Eligible: the zone's live, role-free prefix equal to the address's network. Another zone's is skipped; any other
 * mismatch is ambiguous, since skipping it would build a partial ruleset. */
function classifyRolelessPrefix(
  prefix: PrefixWithRelations,
  address: string,
  zoneId: string,
): 'eligible' | 'skip' | 'ambiguous' {
  if (prefix.zoneId !== zoneId) return 'skip';
  if (prefix.status !== PrefixStatus.ACTIVE || prefix.prefixRole || prefix.role) return 'ambiguous';
  const connected = connectedNetwork(address);
  return connected !== null && connected === connectedNetwork(prefix.prefix) ? 'eligible' : 'ambiguous';
}
