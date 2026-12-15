import { BondParametersSchema } from '@repo/api-client';
import {
  DeviceRole,
  InterfaceType,
  ServerLifecycleStatus,
  TagObjectType,
  ZoneEastWestNetworkType,
  ZoneNetworkType,
} from '@repo/database';
import { intToIpv4, ipInCidr, networkBase } from '@repo/utils';
import { OVERLAY_IFACE_NAME } from '../../../common/netbird-overlay';
import type { DeviceContext, PrefixWithRelations } from '../../device-context/device-context.types';
import { dedupeByMac, preferConfigured } from '../netplan-builders';
import { extractMask, isIpv4, ownHostIps, stripMask, zoneNameservers, type AdditionalRoute } from '../netplan-planner';
import type { NetplanPhase } from '../netplan.service';
import { deriveVpcLifecycle, type VpcLifecycle } from './vpc-lifecycle';
import {
  additionalRouteMetric,
  dedupeAdditionalRoutes,
  dedupeByGateway,
  ethernetMetric,
  northSouthBondMetric,
  SECONDARY_OFFSET,
  vlanMetric,
  VPC_INBAND_FALLBACK_ROUTE,
  VPC_VLAN_SECONDARY_OFFSET,
} from './vpc-planner';

// only the fields read here: indexing the context's interface array yields an intersection no element satisfies
type Interface = {
  id: string;
  name: string;
  type: InterfaceType | null;
  enabled: boolean;
  markConnected: boolean;
  macAddress: string | null;
  mtu: number | null;
  lagId: string | null;
  parent: { name: string } | null;
};
type ContextInterface = DeviceContext['device']['interfaces'][number];

interface Route {
  to: string;
  via?: string;
  metric?: number;
  table?: number;
  scope?: 'link';
}

interface Endpoint {
  match?: { macaddress?: string; name?: string };
  dhcp4?: boolean;
  mtu?: number;
  addresses?: string[];
  routes?: Route[];
  nameservers?: { addresses: string[] };
  optional?: boolean;
  'routing-policy'?: Array<{ from: string; table: number }>;
}

export interface NetplanNetwork {
  version: 2;
  bonds?: Record<
    string,
    Endpoint & { interfaces: string[]; parameters?: Record<string, unknown>; macaddress?: string }
  >;
  ethernets: Record<string, Endpoint>;
  vlans?: Record<string, Endpoint & { id: number; link: string }>;
}

interface IpPlan {
  cidr: string;
  host: string;
  router: string | null;
  routingPriority: number | null;
  role: string;
  prefix: PrefixWithRelations;
  isOobUpstream: boolean;
  additionalRoutes: AdditionalRoute[];
}

interface Group {
  ips: IpPlan[];
  isNorthSouth: boolean;
  isInBand: boolean;
  isZctrlPrimary: boolean;
}

const BASE_METRIC = 100;
const L3_ROUTE_METRIC = 200;
const EXCLUDED_NAMES = new Set([OVERLAY_IFACE_NAME, 'ipmi']);
// tech debt: no data relation carries this route yet, so it stays hardcoded
const ZCTRL_PRIMARY_ROUTE = { to: '10.0.0.0/12', via: '10.2.0.1' };
// above the VLAN ID range, so a non-VLAN endpoint's table can't collide with a VLAN's
const SPARE_TABLE_BASE = 4095;
// default, main and local
const RESERVED_TABLES = new Set([253, 254, 255]);
const COLLATOR = new Intl.Collator('en', { numeric: true });
// NIC default routes take the metric counter in case-insensitive code-point order, not natural order, so
// `eno12409np1` comes before `eno8303`
const caseInsensitiveOrder = (a: string, b: string) => {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  return x < y ? -1 : x > y ? 1 : 0;
};
// callers detect the fallback by identity (`=== WILDCARD_DHCP`), so every fallback path must return this object, not a copy
export const WILDCARD_DHCP: NetplanNetwork = {
  version: 2,
  ethernets: { 'all-interfaces': { match: { name: '*' }, dhcp4: true, optional: true } },
};

// what every phase reads: role, zone type, lifecycle, the renderable interfaces and their tags
interface Facts {
  ctx: DeviceContext;
  isZctrl: boolean;
  isVpc: boolean;
  roceZone: boolean;
  lifecycle: VpcLifecycle;
  interfaces: ContextInterface[];
  cabled: Set<string>;
  tagged: (iface: Interface, slug: string) => boolean;
}

interface Bond {
  name: string;
  members: Interface[];
  // the member whose address put the bond on a bondParameters prefix
  anchor: Interface;
  parameters: Record<string, unknown>;
  isNorthSouth: boolean;
}

type VlanGroup = Group & { id: number; link: string; mtu: number | null };

// The one policy-path netplan. Every branch keys off a DB fact: zone network and east-west type,
// interface tags, prefix VLAN / bondParameters / gateways, cabling, server lifecycle, and role.
export function planNetplan(ctx: DeviceContext, phase: NetplanPhase): NetplanNetwork {
  const isZctrl = ctx.device.role === DeviceRole.Bridge;
  // a zone controller runs one netplan, so the discovery-phase rules never apply to it
  const renderPhase = isZctrl ? 'deploy' : phase;
  const lifecycle = deriveVpcLifecycle(ctx, renderPhase);
  // north-south / in-band tags only carry routing meaning in VPC zones; elsewhere north-south just picks bond members
  const isVpc = ctx.device.zone?.networkType === ZoneNetworkType.VPC;
  const roceZone =
    ctx.device.zone?.networkType === ZoneNetworkType.VPC &&
    ctx.device.zone?.eastWestNetworkType === ZoneEastWestNetworkType.ROCE;
  // live renders are the discovery OS, which never runs the RoCE fabric
  const roce = roceZone && renderPhase !== 'live';
  const interfaceTags = tagsByObject(ctx, TagObjectType.INTERFACE);
  const tagged = (iface: Interface, slug: string) => interfaceTags.get(iface.id)?.has(slug) ?? false;
  // an interface with no known MAC can't be matched reliably. VLANs come from a prefix's VLAN relation on the
  // parent interface or bond, so a VLAN sub-interface object is never rendered as an interface of its own
  const interfaces = ctx.device.interfaces
    .filter(
      (iface) =>
        iface.macAddress &&
        !EXCLUDED_NAMES.has(iface.name.toLowerCase()) &&
        iface.type !== InterfaceType.BOND &&
        !(iface.type === InterfaceType.VIRTUAL && iface.parent),
    )
    .sort((a, b) => COLLATOR.compare(a.name, b.name));

  if (roce && lifecycle.isFailed) {
    // a failed RoCE server only needs its in-band management NIC for recovery
    const inband = interfaces.find((iface) => iface.macAddress && tagged(iface, 'in-band-management'));
    if (!inband?.macAddress) return WILDCARD_DHCP;
    return {
      version: 2,
      ethernets: {
        [inband.name]: { match: { macaddress: inband.macAddress.toLowerCase() }, dhcp4: true, optional: false },
      },
    };
  }

  const facts: Facts = {
    ctx,
    isZctrl,
    isVpc,
    roceZone,
    lifecycle,
    interfaces,
    cabled: new Set(ctx.cabledInterfaceIds),
    tagged,
  };
  const { ipsByInterface, eastWest, northSouthBondable } = planAddresses(facts);
  const northSouth = interfaces.filter(
    (iface) => iface.enabled && iface.type !== InterfaceType.VIRTUAL && tagged(iface, 'north-south'),
  );
  const bonds = deriveBonds(facts, ipsByInterface, northSouth);
  const bondOf = new Map(bonds.flatMap((bond) => bond.members.map((member) => [member.name, bond.name] as const)));
  const { onInterface, onBond, onVlan } = placeAddresses(facts, ipsByInterface, bondOf);

  // the live OS keeps would-be north-south bond members unbonded: the one holding the IP stays down, the rest DHCP
  const liveNorthSouth =
    isVpc && lifecycle.isDiscovery && northSouthBondable && northSouth.length >= 2 ? northSouth : [];
  const nothingToRender =
    onInterface.size === 0 &&
    onBond.size === 0 &&
    onVlan.size === 0 &&
    eastWest.size === 0 &&
    liveNorthSouth.length === 0;
  // a zone controller with nothing addressed still brings up each enabled NIC by MAC (as below), not the name wildcard
  if (nothingToRender && !(isZctrl && interfaces.some((iface) => iface.enabled))) return WILDCARD_DHCP;

  return emitNetwork(facts, { bonds, bondOf, onInterface, onBond, onVlan, eastWest, liveNorthSouth });
}

// resolves each enabled interface's IPv4 addresses to prefix, gateway and routes; RoCE east-west links keep raw
// addresses, and discovery-phase north-south links only record whether they would bond
function planAddresses(facts: Facts) {
  const { ctx, isZctrl, isVpc, roceZone, lifecycle, interfaces, cabled, tagged } = facts;
  const prefixTags = tagsByObject(ctx, TagObjectType.PREFIX);
  const l3Routes = isZctrl ? ctx.ipam.l3RouteIps : [];
  const ipsByInterface = new Map<string, IpPlan[]>();
  // a default route via any address the device holds, on any interface, points the device at itself
  const ownHosts = ownHostIps(ctx, { ipv4Only: true, skipDeprecated: false });
  let northSouthBondable = false;
  const eastWest = new Map<string, string[]>();
  for (const iface of interfaces) {
    if (!iface.enabled) continue;
    const ipv4 = iface.ipAddresses.filter((ip) => isIpv4(ip.address));
    // north-south wins when both tags are set: the double tag is a known mis-tagging
    // checked on the zone, not the phase, so a live render drops east-west links instead of addressing them normally
    if (roceZone && tagged(iface, 'east-west') && !tagged(iface, 'north-south')) {
      const include =
        !lifecycle.isDiscovery &&
        ctx.device.server?.lifecycleStatus !== ServerLifecycleStatus.INVENTORY &&
        cabled.has(iface.id);
      if (include)
        eastWest.set(
          iface.name,
          ipv4.map((ip) => ip.address),
        );
      continue;
    }
    // the discovery OS leaves customer-facing north-south links unaddressed, but notes whether they would bond
    if (isVpc && lifecycle.isDiscovery && tagged(iface, 'north-south')) {
      northSouthBondable ||=
        iface.type !== InterfaceType.VIRTUAL &&
        ipv4.some((ip) => {
          const resolved = resolvePrefix(ctx, ip.address, ip.vrfId ?? null);
          return resolved !== null && bondParameters(resolved.prefix) !== null;
        });
      continue;
    }
    const plans: IpPlan[] = [];
    for (const ip of ipv4) {
      const resolved = resolvePrefix(ctx, ip.address, ip.vrfId ?? null);
      if (!resolved) continue;
      const host = stripMask(ip.address);
      const router = resolved.gateway?.gatewayIp ? stripMask(resolved.gateway.gatewayIp.address) : null;
      plans.push({
        cidr: `${host}/${extractMask(resolved.prefix.prefix)}`,
        host,
        router: router !== null && ownHosts.has(router) ? null : router,
        routingPriority: resolved.gateway?.routingPriority ?? null,
        role: resolved.prefix.prefixRole?.slug ?? 'secondary',
        prefix: resolved.prefix,
        isOobUpstream: prefixTags.get(resolved.prefix.id)?.has('oob-upstream') ?? false,
        additionalRoutes: l3Routes
          .filter((sibling) => sibling.containingPrefixId === resolved.prefix.id)
          .map((sibling) => ({ to: sibling.routingPrefix, via: sibling.address, metric: L3_ROUTE_METRIC })),
      });
    }
    if (plans.length > 0) ipsByInterface.set(iface.name, plans);
  }
  return { ipsByInterface, eastWest, northSouthBondable };
}

// a bond needs an address on a bondParameters prefix. north-south tags name the members when the host has any;
// otherwise a LAG does, then same-type NICs that are enabled and connected. one interface is never a bond
function deriveBonds(facts: Facts, ipsByInterface: Map<string, IpPlan[]>, northSouth: Interface[]): Bond[] {
  const { isVpc, interfaces, cabled } = facts;
  const bonds: Bond[] = [];
  const anchors = interfaces.flatMap((iface) =>
    (ipsByInterface.get(iface.name) ?? []).flatMap((ip) => {
      const parameters = bondParameters(ip.prefix);
      return parameters && iface.type !== InterfaceType.VIRTUAL ? [{ iface, parameters, prefixId: ip.prefix.id }] : [];
    }),
  );
  const northSouthAnchor =
    northSouth.length >= 2 ? anchors.find((anchor) => northSouth.includes(anchor.iface)) : undefined;
  if (northSouthAnchor) {
    bonds.push({
      name: 'bond0',
      members: northSouth,
      anchor: northSouthAnchor.iface,
      parameters: northSouthAnchor.parameters,
      isNorthSouth: isVpc,
    });
    return bonds;
  }
  const groups = new Map<string, { anchor: (typeof anchors)[number]; members: Set<Interface> }>();
  for (const anchor of anchors) {
    const key = anchor.iface.lagId ? `lag:${anchor.iface.lagId}` : `prefix:${anchor.prefixId}:${anchor.iface.type}`;
    const group = groups.get(key) ?? { anchor, members: new Set<Interface>() };
    group.members.add(anchor.iface);
    groups.set(key, group);
  }
  const claimed = new Set<string>();
  for (const { anchor, members } of groups.values()) {
    for (const iface of interfaces) {
      if (members.has(iface) || claimed.has(iface.name) || iface.type === InterfaceType.VIRTUAL || !iface.enabled) {
        continue;
      }
      const joins = anchor.iface.lagId
        ? iface.lagId === anchor.iface.lagId
        : !iface.lagId &&
          iface.type === anchor.iface.type &&
          (iface.markConnected || cabled.has(iface.id)) &&
          (ipsByInterface.get(iface.name) ?? []).every((ip) => ip.prefix.id === anchor.prefixId);
      if (joins) members.add(iface);
    }
    if (members.size < 2 || [...members].some((member) => claimed.has(member.name))) continue;
    for (const member of members) claimed.add(member.name);
    bonds.push({
      name: `bond${bonds.length}`,
      members: [...members].sort((a, b) => COLLATOR.compare(a.name, b.name)),
      anchor: anchor.iface,
      parameters: anchor.parameters,
      isNorthSouth: false,
    });
  }
  return bonds;
}

// place every address: the bond takes its bondParameters-prefix IPs, a VLAN-linked prefix makes a VLAN,
// everything else stays on its interface
function placeAddresses(facts: Facts, ipsByInterface: Map<string, IpPlan[]>, bondOf: Map<string, string>) {
  const { isZctrl, isVpc, interfaces, tagged } = facts;
  const onInterface = new Map<string, Group>();
  const onBond = new Map<string, Group>();
  const onVlan = new Map<string, VlanGroup>();
  const newGroup = (iface: Interface): Group => ({
    ips: [],
    isNorthSouth: isVpc && tagged(iface, 'north-south'),
    isInBand: isVpc && tagged(iface, 'in-band-management'),
    isZctrlPrimary: tagged(iface, 'bridge-primary'),
  });
  const groupFor = (map: Map<string, Group>, name: string, iface: Interface) => {
    const group = map.get(name) ?? newGroup(iface);
    map.set(name, group);
    return group;
  };
  for (const iface of interfaces) {
    const bondName = bondOf.get(iface.name);
    for (const ip of ipsByInterface.get(iface.name) ?? []) {
      // the VLAN says whether this role's switch ports trunk it; an untagged side keeps the address on the parent
      const vlan = (isZctrl ? ip.prefix.vlan?.tagBridges : ip.prefix.vlan?.tagServers) ? ip.prefix.vlan : null;
      if (vlan) {
        const link = bondName ?? iface.name;
        const name = `${link}.${vlan.vid}`;
        const group = onVlan.get(name) ?? { ...newGroup(iface), id: vlan.vid, link, mtu: iface.mtu };
        group.ips.push(ip);
        onVlan.set(name, group);
      } else if (bondName && bondParameters(ip.prefix) !== null) {
        groupFor(onBond, bondName, iface).ips.push(ip);
      } else {
        groupFor(onInterface, iface.name, iface).ips.push(ip);
      }
    }
  }
  return { onInterface, onBond, onVlan };
}

// the default-route metric counter: each default route rendered takes the current value and advances it, so the
// order emitNetwork renders bonds, NICs and VLANs in decides which route wins
interface MetricCounter {
  value: number;
}

function emitNetwork(
  facts: Facts,
  plan: {
    bonds: Bond[];
    bondOf: Map<string, string>;
    onInterface: Map<string, Group>;
    onBond: Map<string, Group>;
    onVlan: Map<string, VlanGroup>;
    eastWest: Map<string, string[]>;
    liveNorthSouth: Interface[];
  },
): NetplanNetwork {
  const { ctx, isZctrl, isVpc, roceZone, lifecycle, interfaces, cabled, tagged } = facts;
  const { bonds, bondOf, onInterface, onBond, onVlan, eastWest, liveNorthSouth } = plan;
  const metric: MetricCounter = { value: BASE_METRIC };
  const dns = zoneNameservers(ctx);
  // the secondary-role offset keeps a primary prefix's default route ahead whatever the interface order: +50 on VPC
  // servers, +500 everywhere else
  const secondaryOffset = isVpc && !isZctrl ? VPC_VLAN_SECONDARY_OFFSET : SECONDARY_OFFSET;
  const byRole = (ip: IpPlan) => roleMetric(lifecycle, secondaryOffset, false, ip, metric);
  const addressedWith = (group: Group, defaultMetric: (ip: IpPlan) => number | null) =>
    addressed(group, isZctrl ? byRole : defaultMetric, isZctrl, dns, metric);
  const interfaceMetric = (group: Group) => (ip: IpPlan) =>
    group.isNorthSouth || group.isInBand
      ? ethernetMetric(
          {
            isNorthSouth: group.isNorthSouth,
            isInBand: group.isInBand,
            isDeprovisioning: lifecycle.isDeprovisioning,
            routingPriority: ip.routingPriority,
          },
          metric.value,
        )
      : byRole(ip);

  const vlanLinks = new Set([...onVlan.values()].map((vlan) => vlan.link));
  // FLAT servers that carry VLANs have their own unused-NIC rules
  const vlanHost = !isZctrl && !isVpc && onVlan.size > 0;
  const anchored = new Set([...bondOf.keys(), ...vlanLinks, ...liveNorthSouth.map((iface) => iface.name)]);
  const survivors = dedupeByMac(
    ctx.device.id,
    [...interfaces].sort(preferConfigured((iface) => onInterface.has(iface.name) || eastWest.has(iface.name))),
    (iface) => iface.macAddress,
    anchored,
  ).sort((a, b) => caseInsensitiveOrder(a.name, b.name));

  const ethernets: NetplanNetwork['ethernets'] = {};
  const network: NetplanNetwork = { version: 2, ethernets };
  const renderBond = (bond: Bond) => {
    const group = onBond.get(bond.name);
    // a bond presents the mac of the member its IP is assigned to
    const mac = bond.anchor.macAddress;
    const mtu = bond.members[0]?.mtu;
    network.bonds = {
      ...network.bonds,
      [bond.name]: {
        interfaces: bond.members.map((member) => member.name),
        parameters: bond.parameters,
        ...(mac ? { macaddress: mac.toLowerCase() } : {}),
        ...(mtu != null ? { mtu } : {}),
        ...(group
          ? addressedWith(group, (ip) =>
              bond.isNorthSouth ? northSouthBondMetric(lifecycle.isDeprovisioning) : byRole(ip),
            )
          : { dhcp4: false }),
      },
    };
  };
  // a bond's default route outranks the NICs' when nothing else decides, so its route takes the counter first. a
  // north-south bond's metric is fixed, so it renders after the NICs and leaves their counter alone
  for (const bond of bonds) if (!bond.isNorthSouth) renderBond(bond);
  for (const iface of survivors) {
    const match = iface.macAddress ? { match: { macaddress: iface.macAddress.toLowerCase() } } : {};
    const cidrs = eastWest.get(iface.name);
    const group = onInterface.get(iface.name);
    const liveMember = liveNorthSouth.indexOf(iface);
    const bondName = bondOf.get(iface.name);
    if (liveMember >= 0) {
      ethernets[iface.name] =
        iface.ipAddresses.length > 0
          ? { ...match, dhcp4: false, optional: !(iface.enabled && iface.markConnected) }
          : { ...match, dhcp4: true, ...(iface.mtu != null ? { mtu: iface.mtu } : {}), optional: false };
    } else if (bondName) {
      // the bond carries the addressing and survives a dead member, so boot need not wait on each member link.
      // members of a VLAN-carrying bond also get dhcp4: false
      ethernets[iface.name] = { ...match, ...(vlanLinks.has(bondName) ? { dhcp4: false } : {}), optional: true };
    } else if (cidrs) {
      ethernets[iface.name] = {
        ...match,
        dhcp4: false,
        ...(cidrs.length > 0 && iface.mtu != null ? { mtu: iface.mtu } : {}),
        ...(cidrs.length > 0 ? { addresses: cidrs } : {}),
      };
    } else if (group) {
      ethernets[iface.name] = {
        ...match,
        ...(iface.mtu != null ? { mtu: iface.mtu } : {}),
        ...addressedWith(group, interfaceMetric(group)),
        optional: false,
      };
    } else if (vlanLinks.has(iface.name)) {
      ethernets[iface.name] = { ...match, dhcp4: false, optional: vlanHost };
    } else if (isZctrl && iface.enabled) {
      ethernets[iface.name] = { ...match, dhcp4: true, optional: true };
    } else if (vlanHost) {
      // on a FLAT server carrying VLANs, an unused NIC DHCPs without blocking boot, and one that is disabled and
      // uncabled is left out
      if (iface.macAddress && (iface.enabled || cabled.has(iface.id))) {
        ethernets[iface.name] = { ...match, dhcp4: true, optional: true };
      }
    } else if (!isZctrl && iface.macAddress && !(roceZone && tagged(iface, 'east-west'))) {
      // a NIC the plan doesn't otherwise use still gets a block: in a VPC zone an enabled one with no address DHCPs,
      // anything else comes up unaddressed. A RoCE east-west link this render leaves out stays out entirely.
      ethernets[iface.name] =
        isVpc && iface.enabled && iface.ipAddresses.length === 0
          ? { ...match, dhcp4: true, ...(iface.mtu != null ? { mtu: iface.mtu } : {}), optional: false }
          : { ...match, dhcp4: false, optional: !(iface.enabled && iface.markConnected) };
    }
  }

  for (const bond of bonds) if (bond.isNorthSouth) renderBond(bond);
  if (onVlan.size > 0) {
    network.vlans = {};
    for (const [name, vlan] of onVlan) {
      network.vlans[name] = {
        id: vlan.id,
        link: vlan.link,
        ...(vlan.mtu != null ? { mtu: vlan.mtu } : {}),
        ...addressedWith(vlan, (ip) => roleMetric(lifecycle, secondaryOffset, vlan.isNorthSouth, ip, metric)),
      };
    }
  }

  // with defaults through more than one gateway, replies leave by the lowest metric whatever their source and get dropped
  // upstream, so each gateway gets its own table (the VLAN ID where it can) and a rule routing its addresses there
  const isDefault = (route: Route) => route.to === '0.0.0.0/0' && route.via !== undefined;
  const endpoints: Array<{ endpoint: Endpoint; vid: number | null }> = [
    ...Object.values(network.bonds ?? {}).map((endpoint) => ({ endpoint, vid: null })),
    ...Object.values(ethernets).map((endpoint) => ({ endpoint, vid: null })),
    ...Object.values(network.vlans ?? {}).map((endpoint) => ({ endpoint, vid: endpoint.id })),
  ];
  const gatewayed = endpoints.filter(({ endpoint }) => endpoint.routes?.some(isDefault));
  const gateways = new Set(
    gatewayed.flatMap(({ endpoint }) => (endpoint.routes ?? []).filter(isDefault).map((route) => route.via)),
  );
  // VPC zones keep their metric-tuned defaults
  if (!isVpc && gateways.size > 1) {
    // the rule outranks main, so each table also carries main's connected subnets and gatewayed routes, on their own endpoint
    const main = new Map(
      endpoints.map(({ endpoint }) => [
        endpoint,
        [
          ...(endpoint.routes ?? []).filter((route) => !isDefault(route) && route.via && route.table === undefined),
          ...new Set(
            (endpoint.addresses ?? []).map((cidr) => `${intToIpv4(networkBase(cidr) ?? 0)}/${extractMask(cidr)}`),
          ),
        ],
      ]),
    );
    const used = new Set<number>();
    let spare = SPARE_TABLE_BASE;
    for (const { endpoint, vid } of gatewayed) {
      const policy: NonNullable<Endpoint['routing-policy']> = [];
      for (const { via } of (endpoint.routes ?? []).filter(isDefault)) {
        if (!via) continue;
        const sources = (endpoint.addresses ?? []).filter((cidr) => ipInCidr(via, cidr));
        if (sources.length === 0) continue;
        const table = vid !== null && !used.has(vid) && !RESERVED_TABLES.has(vid) ? vid : spare++;
        used.add(table);
        for (const [owner, carried] of main) {
          const tabled: Route[] = carried.map((route) =>
            typeof route === 'string' ? { to: route, scope: 'link', table } : { to: route.to, via: route.via, table },
          );
          if (owner === endpoint) tabled.unshift({ to: '0.0.0.0/0', via, table });
          if (tabled.length > 0) owner.routes = [...(owner.routes ?? []), ...tabled];
        }
        policy.push(...sources.map((cidr) => ({ from: `${stripMask(cidr)}/32`, table })));
      }
      if (policy.length > 0) endpoint['routing-policy'] = policy;
    }
  }
  return network;
}

// an addressed endpoint: one default route per distinct gateway, each taking the counter's value and advancing it
function addressed(
  group: Group,
  defaultMetric: (ip: IpPlan) => number | null,
  isZctrl: boolean,
  dns: string[],
  metric: MetricCounter,
): Endpoint {
  const routes: Route[] = [];
  for (const ip of dedupeByGateway(group.ips)) {
    // zone controllers skip the in-band and north-south rules, keeping only the prefix-role offset
    const value = ip.isOobUpstream ? null : defaultMetric(ip);
    routes.push({ to: '0.0.0.0/0', via: ip.router!, ...(value === null ? {} : { metric: value }) });
    metric.value += 1;
  }
  if (!group.isNorthSouth) {
    for (const route of dedupeAdditionalRoutes(group.ips.flatMap((ip) => ip.additionalRoutes))) {
      routes.push({ to: route.to, via: route.via, metric: additionalRouteMetric(route.metric, group.isInBand) });
    }
  }
  // a server rule: bridges reach 10/8 through their bridge-primary route instead
  const inbandGateway = group.isInBand && !isZctrl ? group.ips.find((ip) => ip.router)?.router : undefined;
  if (inbandGateway) routes.push({ ...VPC_INBAND_FALLBACK_ROUTE, via: inbandGateway });
  if (group.isZctrlPrimary) routes.push({ ...ZCTRL_PRIMARY_ROUTE });
  const hasGateway = group.ips.some((ip) => ip.router);
  return {
    dhcp4: false,
    addresses: group.ips.map((ip) => ip.cidr),
    ...(routes.length > 0 ? { routes } : {}),
    ...(hasGateway ? { nameservers: { addresses: dns } } : {}),
  };
}

function roleMetric(
  lifecycle: VpcLifecycle,
  secondaryOffset: number,
  isNorthSouth: boolean,
  ip: IpPlan,
  metric: MetricCounter,
): number | null {
  return vlanMetric(
    {
      isNorthSouth,
      isDeprovisioning: lifecycle.isDeprovisioning,
      routingPriority: ip.routingPriority,
      role: ip.role,
      secondaryOffset,
    },
    metric.value,
  );
}

/** The most specific prefix in the IP's own VRF, preferring one whose gateway sits there; pinned by the pick fixture. */
export function resolvePrefix(
  ctx: DeviceContext,
  address: string,
  vrfId: string | null,
): { prefix: PrefixWithRelations; gateway: PrefixWithRelations['gateways'][number] | null } | null {
  const host = stripMask(address);
  const byId = new Map([...ctx.ipam.prefixes, ...ctx.ipam.vrfPrefixes].map((prefix) => [prefix.id, prefix]));
  const candidates = [...byId.values()]
    .filter((prefix) => (vrfId === null || prefix.vrfId === vrfId) && ipInCidr(host, prefix.prefix))
    .map((prefix) => {
      const vrf = vrfId ?? prefix.vrfId ?? null;
      const gateway =
        prefix.gateways.find((g) => g.vrfId === vrf) ?? prefix.gateways.find((g) => g.vrfId === null) ?? null;
      return { prefix, gateway };
    })
    .sort((a, b) => Number(extractMask(b.prefix.prefix)) - Number(extractMask(a.prefix.prefix)));
  return candidates.find((candidate) => candidate.gateway) ?? candidates[0] ?? null;
}

function bondParameters(prefix: PrefixWithRelations): Record<string, unknown> | null {
  // malformed JSONB degrades to no bond, matching the IPAM API's null
  return BondParametersSchema.safeParse(prefix.bondParameters).data ?? null;
}

function tagsByObject(ctx: DeviceContext, objectType: TagObjectType): Map<string, Set<string>> {
  const tags = new Map<string, Set<string>>();
  for (const assignment of ctx.tagAssignments) {
    if (assignment.objectType !== objectType) continue;
    const slugs = tags.get(assignment.objectId) ?? new Set<string>();
    slugs.add(assignment.tag.slug);
    tags.set(assignment.objectId, slugs);
  }
  return tags;
}
