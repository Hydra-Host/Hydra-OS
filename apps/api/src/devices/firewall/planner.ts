// DeviceContext -> FirewallRuleset. Rule order is load-bearing: evaluated
// top-to-bottom, so denies precede allows and defaults/enable come last.

import { DeviceRole, InterfaceType, TagObjectType, ZoneNetworkType } from '@repo/database';
import { OVERLAY_IFACE_NAME } from '../../common/netbird-overlay';
import type { DeviceContext, DeviceWithRelations, PrefixWithRelations } from '../device-context/device-context.types';
import { withoutDeprecatedIps } from '../netplan/network-plan';
import { planNetplan } from '../netplan/render/netplan';
import {
  HYDRA_DATACENTER_SUBNETS,
  NON_VPC_BLOCKED_PORTS,
  PUBLIC_ACCESS_PORTS,
  SSH_PORT,
  VPC_DRBD_PORT,
  VPC_INTERNAL_DENY_PORTS,
  VPC_NAT_EXTRA_SUBNETS,
  VPC_NAT_SERVICE,
  VPC_WIREGUARD_PORT,
  ZCTRL_NETWORK_ROLE_SLUGS,
} from './constants';
import { deriveRolelessZonePrefixes, eligibleInterfaces } from './roleless-topology';
import type { FirewallBlock, FirewallRule, FirewallRuleset } from './types';

type DeviceInterface = DeviceWithRelations['interfaces'][number];

const TUNNEL_NAME = /^(wt|wg|nb|tun)\d+$/i;

/** VPC-only derivations, from the device's zone controller prefixes + the `oob` tags. */
export interface VpcDerivations {
  /** UFM HA DRBD sync sources: the OOB subnet + the device's primary zone controller subnet(s). */
  drbdSources: { cidr: string; label: string }[];
  /** The `oob`-tagged interface, or null. */
  oob: DeviceInterface | null;
  /** Containing prefix of the OOB interface's IP, or null. */
  oobPrefix: PrefixWithRelations | null;
  /** NAT egress interface (oob-upstream, VLAN-suffixed), or null. */
  natEgress: string | null;
  /** Zone controller prefixes not attached to the upstream, so a packet arriving there with one as its source is spoofed. */
  spoofedOnEgress: PrefixWithRelations[];
}

export interface ZctrlNetworkOptions {
  /** With no role-bearing prefix, use the zone's roleless prefixes on the device's own interfaces. */
  rolelessFallback?: boolean;
}

export interface FirewallPlanOptions extends ZctrlNetworkOptions {
  /** Lead the incoming and routed rules with an allow on wt0, whether or not the inventory has a wt0 row. */
  overlayLead?: boolean;
  /** Leave the IPv6 forwarding sysctl out of the defaults; a zone controller never touches it. */
  omitIpv6Forwarding?: boolean;
}

/** The plan a zone controller gets, in the apply payload and in the Firewall tab alike. */
export const ZONE_CONTROLLER_PLAN: FirewallPlanOptions = {
  rolelessFallback: true,
  overlayLead: true,
  omitIpv6Forwarding: true,
};

/** The options for a device's rendered plan: the zone controller plan for a zone controller, the plain one for any other. */
export function planOptionsFor(ctx: DeviceContext): FirewallPlanOptions {
  return ctx.device.role === DeviceRole.Bridge ? ZONE_CONTROLLER_PLAN : {};
}

export function planFirewallRuleset(ctx: DeviceContext, opts: FirewallPlanOptions = {}): FirewallRuleset {
  const isVpc = ctx.device.zone?.networkType === ZoneNetworkType.VPC;

  const zctrlPrefixes = deriveZctrlNetworkPrefixes(ctx, opts);
  const zctrlInterfaceNames = deriveZctrlInterfaceNames(ctx);
  const overlayInterface = deriveOverlayVpnInterface(ctx);
  const vpc = isVpc ? deriveVpc(ctx, zctrlPrefixes) : null;

  const blocks: FirewallBlock[] = [
    buildRulesBlock({
      zctrlPrefixes,
      zctrlInterfaceNames,
      overlayInterface,
      overlayLead: !!opts.overlayLead,
      vpc,
      isZoneController: ctx.device.role === DeviceRole.Bridge,
    }),
    buildDefaultsBlock(!opts.omitIpv6Forwarding),
  ];

  if (vpc) {
    blocks.push(buildNatBlock(vpc));
  }

  return { deviceId: ctx.device.id, isVpc, blocks };
}

/** A prefix counts as a "zone controller network" when its role slug is primary/management. */
function isZctrlRole(prefix: PrefixWithRelations): boolean {
  const slug = prefix.prefixRole?.slug;
  return !!slug && ZCTRL_NETWORK_ROLE_SLUGS.has(slug);
}

/** The OOB subnet: containing prefix of the oob-tagged interface's IPs; prefers the prefix with no zone
 * controller role when the interface also carries a zone controller IP, sorted by CIDR to stay deterministic. */
function oobPrefixOf(ctx: DeviceContext, iface: DeviceInterface): PrefixWithRelations | null {
  const byId = new Map<string, PrefixWithRelations>();
  for (const ip of iface.ipAddresses) {
    const prefix = ctx.prefixByIpId[ip.id];
    if (prefix) byId.set(prefix.id, prefix);
  }
  const candidates = [...byId.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));
  const nonZctrl = candidates.filter((p) => !isZctrlRole(p));
  return nonZctrl[0] ?? candidates[0] ?? null;
}

/** The device's "zone controller networks": attached prefixes (wt0/IPMI excluded) plus `l3-route` ones, deduped and sorted by
 * CIDR. Primary/management role only; with none and `rolelessFallback`, the connected roleless zone networks instead. */
export function deriveZctrlNetworkPrefixes(ctx: DeviceContext, opts: ZctrlNetworkOptions = {}): PrefixWithRelations[] {
  const selected = new Map<string, PrefixWithRelations>();
  const attachedIds = new Set<string>();

  for (const iface of eligibleInterfaces(ctx)) {
    for (const ip of iface.ipAddresses) {
      const prefix = ctx.prefixByIpId[ip.id];
      if (!prefix) continue;
      attachedIds.add(prefix.id);
      if (isZctrlRole(prefix)) selected.set(prefix.id, prefix);
    }
  }

  const prefixByCidr = new Map(ctx.ipam.prefixes.map((p) => [p.prefix, p]));
  for (const routeIp of ctx.ipam.l3RouteIps) {
    if (!attachedIds.has(routeIp.containingPrefixId)) continue;
    const routed = prefixByCidr.get(routeIp.routingPrefix);
    if (routed && isZctrlRole(routed)) selected.set(routed.id, routed);
  }

  // operator-curated roles are never widened: the fallback runs only when no prefix carries one
  if (selected.size === 0 && opts.rolelessFallback) {
    for (const prefix of deriveRolelessZonePrefixes(ctx)) selected.set(prefix.id, prefix);
  }

  return [...selected.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));
}

/** How many networks the roleless fallback supplies for this device: 0 when a role-bearing prefix exists or none is eligible. */
export function rolelessFallbackNetworkCount(ctx: DeviceContext): number {
  if (deriveZctrlNetworkPrefixes(ctx).length > 0) return 0;
  return deriveZctrlNetworkPrefixes(ctx, { rolelessFallback: true }).length;
}

/** The L3 interfaces netplan renders (VLAN subinterfaces, bond0): the netbird routed egress targets. */
function deriveZctrlInterfaceNames(ctx: DeviceContext): string[] {
  const network = planNetplan(withoutDeprecatedIps(ctx), 'deploy');
  const names = [
    ...Object.entries(network.ethernets),
    ...Object.entries(network.bonds ?? {}),
    ...Object.entries(network.vlans ?? {}),
  ].flatMap(([name, endpoint]) => (endpoint.addresses?.length ? [name] : []));
  return names.sort((a, b) => a.localeCompare(b));
}

/** Overlay VPN interface: a top-level VIRTUAL row with no MAC and a tunnel name, never one a network report recorded
 * (a recorded `wg0` would get an allow-all rule). Ties prefer `wt0`, else the first alphabetically. */
export function deriveOverlayVpnInterface(ctx: DeviceContext): string | null {
  const recorded = new Set(ctx.networkFactInterfaceIds ?? []);
  const candidates = ctx.device.interfaces
    .filter(
      (i) =>
        i.type === InterfaceType.VIRTUAL &&
        !i.macAddress &&
        !i.parentId &&
        TUNNEL_NAME.test(i.name) &&
        !recorded.has(i.id),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
  const netbird = candidates.find((i) => i.name.toLowerCase() === OVERLAY_IFACE_NAME);
  return (netbird ?? candidates[0])?.name ?? null;
}

/** Eligible interfaces carrying tag `slug`; safe since oob/oob-upstream tags always sit on physical
 * ports, never wt0/IPMI. */
function interfacesTaggedWith(ctx: DeviceContext, slug: string): DeviceInterface[] {
  const taggedIds = new Set(
    ctx.tagAssignments
      .filter((a) => a.objectType === TagObjectType.INTERFACE && a.tag.slug === slug)
      .map((a) => a.objectId),
  );
  return eligibleInterfaces(ctx).filter((iface) => taggedIds.has(iface.id));
}

function interfaceTaggedWith(ctx: DeviceContext, slug: string): DeviceInterface | null {
  return interfacesTaggedWith(ctx, slug)[0] ?? null;
}

/** The oob-upstream interface, `.vid`-suffixed when its prefix is VLAN-tagged. */
function deriveNatEgressInterface(ctx: DeviceContext, oobUpstream: DeviceInterface | null): string | null {
  if (!oobUpstream) return null;
  for (const ip of oobUpstream.ipAddresses) {
    const prefix = ctx.prefixByIpId[ip.id];
    if (prefix?.vlan) {
      return `${oobUpstream.name}.${prefix.vlan.vid}`;
    }
  }
  return oobUpstream.name;
}

/** BMC is the management-role subset; DRBD syncs from OOB + primary prefixes. */
export function deriveVpc(ctx: DeviceContext, zctrlPrefixes: PrefixWithRelations[]): VpcDerivations {
  const primaryPrefixes = zctrlPrefixes.filter((p) => p.prefixRole?.slug === 'primary');

  const oob = interfaceTaggedWith(ctx, 'oob');
  const oobUpstream = interfaceTaggedWith(ctx, 'oob-upstream');
  const oobPrefix = oob ? oobPrefixOf(ctx, oob) : null;
  const natEgress = deriveNatEgressInterface(ctx, oobUpstream);
  const upstreamPrefixIds = new Set(oobUpstream?.ipAddresses.map((ip) => ctx.prefixByIpId[ip.id]?.id));
  const spoofedOnEgress = natEgress ? zctrlPrefixes.filter((p) => !upstreamPrefixIds.has(p.id)) : [];

  const drbdSources: { cidr: string; label: string }[] = [];
  if (oobPrefix) drbdSources.push({ cidr: oobPrefix.prefix, label: 'OOB' });
  // The label is rendered into a ufw rule comment on devices; it must keep its bytes.
  for (const p of primaryPrefixes) {
    drbdSources.push({ cidr: p.prefix, label: 'Bridge Primary' });
  }

  return { drbdSources, oob, oobPrefix, natEgress, spoofedOnEgress };
}

interface RulesBlockInput {
  zctrlPrefixes: PrefixWithRelations[];
  zctrlInterfaceNames: string[];
  /** Overlay VPN interface name (WireGuard/NetBird), or null when absent. */
  overlayInterface: string | null;
  /** Lead with the wt0 allows; they stand in for the overlay rules when the overlay is wt0. */
  overlayLead: boolean;
  vpc: VpcDerivations | null;
  /** Zone controllers take SSH on wt0 only; zone controller prefixes and datacenter subnets are denied it. */
  isZoneController: boolean;
}

function buildRulesBlock({
  zctrlPrefixes,
  zctrlInterfaceNames,
  overlayInterface,
  overlayLead,
  vpc,
  isZoneController,
}: RulesBlockInput): FirewallBlock {
  const rules: FirewallRule[] = [];

  // Reset to a clean state first, so applying the full ruleset is idempotent.
  rules.push({ kind: 'reset', comment: 'Reset to a clean state before applying' });

  // NetBird routes its own traffic: wt0 skips the denies below, and the host chains decide it.
  if (overlayLead) {
    rules.push({ kind: 'interface', action: 'allow', direction: 'in', iface: OVERLAY_IFACE_NAME, comment: 'Netbird' });
    rules.push({ kind: 'route', action: 'allow', inIface: OVERLAY_IFACE_NAME, comment: 'Netbird' });
  }

  // Deny internal service ports from each zone controller network (attached + routed L3).
  // VPC additionally blocks CIFS/NetBIOS.
  const blockedPorts = vpc ? VPC_INTERNAL_DENY_PORTS : NON_VPC_BLOCKED_PORTS;
  for (const prefix of zctrlPrefixes) {
    for (const { port, comment } of blockedPorts) {
      rules.push({
        kind: 'from',
        action: 'deny',
        src: prefix.prefix,
        port,
        proto: 'tcp',
        comment: `${vpc ? 'VPC - ' : ''}Block ${comment} from ${prefix.prefix}`,
      });
    }
  }

  // Zone controllers take SSH on wt0 only (the immutable image's policy): deny it from every zone controller prefix
  // (the primary block is the customer's) and every datacenter subnet, ahead of their blanket allows below (ufw is first-match).
  if (isZoneController) {
    // Never a lockout: admit SSH on wt0 by name when the overlay is absent or renamed (the wt0 lead already admits it).
    // Before the denies: a source-only ufw deny matches every interface, so rule order keeps overlay SSH admitted.
    const sshOverlayIfaces = new Set<string>();
    if (!overlayLead && overlayInterface?.toLowerCase() !== OVERLAY_IFACE_NAME)
      sshOverlayIfaces.add(OVERLAY_IFACE_NAME);
    if (overlayInterface && overlayInterface !== OVERLAY_IFACE_NAME) sshOverlayIfaces.add(overlayInterface);
    for (const iface of sshOverlayIfaces) {
      rules.push({
        kind: 'interface',
        action: 'allow',
        direction: 'in',
        iface,
        port: SSH_PORT,
        proto: 'tcp',
        comment: 'SSH over overlay',
      });
    }
    const sshDenySources = new Set([...zctrlPrefixes.map((p) => p.prefix), ...HYDRA_DATACENTER_SUBNETS]);
    for (const src of sshDenySources) {
      rules.push({ kind: 'from', action: 'deny', src, port: SSH_PORT, proto: 'tcp', comment: `Block SSH from ${src}` });
    }
  }

  // VPC: drop internal sources arriving on the upstream before the allows below accept them, as dcc's `! -i WAN` does.
  if (vpc?.natEgress) {
    for (const prefix of vpc.spoofedOnEgress) {
      rules.push({
        kind: 'from',
        action: 'deny',
        iface: vpc.natEgress,
        src: prefix.prefix,
        comment: `VPC - Anti-spoof ${prefix.prefix} on upstream`,
      });
    }
  }

  // Allow zone controller networks (attached + routed L3).
  for (const prefix of zctrlPrefixes) {
    rules.push({
      kind: 'from',
      action: 'allow',
      src: prefix.prefix,
      comment: `${prefix.prefixRole?.slug ?? 'zone'} network`,
    });
  }

  // Allow all from Hydra datacenter.
  for (const src of HYDRA_DATACENTER_SUBNETS) {
    rules.push({ kind: 'from', action: 'allow', src, comment: 'Hydra DC' });
  }

  // Overlay VPN (WireGuard/NetBird): incoming + routed to each zone controller interface.
  if (overlayInterface && !(overlayLead && overlayInterface === OVERLAY_IFACE_NAME)) {
    rules.push({ kind: 'interface', action: 'allow', direction: 'in', iface: overlayInterface, comment: 'Netbird' });
    for (const iface of zctrlInterfaceNames) {
      rules.push({ kind: 'route', action: 'allow', inIface: overlayInterface, outIface: iface, comment: 'Netbird' });
    }
  }

  // VPC: UFM HA DRBD sync.
  if (vpc) {
    for (const { cidr, label } of vpc.drbdSources) {
      rules.push({
        kind: 'from',
        action: 'allow',
        src: cidr,
        port: VPC_DRBD_PORT,
        proto: 'tcp',
        comment: `VPC - UFM HA DRBD sync from ${label}`,
      });
    }
  }

  // VPC: netbird wireguard on the upstream, so peers connect directly rather than via relay.
  if (vpc?.natEgress) {
    rules.push({
      kind: 'interface',
      action: 'allow',
      direction: 'in',
      iface: vpc.natEgress,
      port: VPC_WIREGUARD_PORT,
      proto: 'udp',
      comment: 'VPC - NetBird WireGuard',
    });
  }

  // Zone controllers reach SSH on wt0 only (the overlay rules); only other devices open it to any source.
  const publicPorts = isZoneController ? PUBLIC_ACCESS_PORTS.filter((p) => p.port !== SSH_PORT) : PUBLIC_ACCESS_PORTS;
  for (const { port, comment } of publicPorts) {
    rules.push({ kind: 'port', action: 'allow', port, proto: 'tcp', comment });
  }

  // The by-name wt0 SSH allow is emitted ahead of the SSH denies; with the wt0 lead the leading allow already admits SSH.
  const sshWarnings: string[] = [];
  if (isZoneController) {
    if (!overlayInterface && !overlayLead) {
      sshWarnings.push(
        `no overlay interface in inventory — SSH is allowed on ${OVERLAY_IFACE_NAME} by name. Add the overlay interface`,
      );
    }
  }

  const baseDescription =
    'Resets to a clean state, then applies rules in order. Denies precede allows; rules are evaluated top-to-bottom.';
  return {
    id: 'firewall-rules',
    title: 'Firewall Rules',
    vpcOnly: false,
    description: sshWarnings.length ? `${baseDescription} Warning: ${sshWarnings.join('; ')}.` : baseDescription,
    rules,
  };
}

function buildDefaultsBlock(ipv6Forwarding: boolean): FirewallBlock {
  return {
    id: 'firewall-defaults',
    title: 'Defaults & Enable',
    vpcOnly: false,
    description:
      'Default chain policies, IP forwarding, logging, and enabling the firewall. Apply after the rules above.',
    rules: [
      { kind: 'default', direction: 'incoming', policy: 'deny' },
      { kind: 'default', direction: 'outgoing', policy: 'allow' },
      { kind: 'default', direction: 'routed', policy: 'allow' },
      { kind: 'sysctl', key: 'net.ipv4.ip_forward', value: '1', comment: 'Enable IP forwarding for routed traffic' },
      // the netbird route rules are emitted for both families; ip6 forwarding is off by default
      ...(ipv6Forwarding
        ? [
            {
              kind: 'sysctl',
              key: 'net.ipv6.conf.all.forwarding',
              value: '1',
              comment: 'Enable IPv6 forwarding for routed traffic',
            } as const,
          ]
        : []),
      { kind: 'logging', comment: 'Enable firewall logging' },
      { kind: 'enable' },
    ],
  };
}

/** VPC NAT + FORWARD, masquerading the OOB subnet (plus extras) out the upstream interface. Renders
 * empty-with-a-warning when oob tags are missing, so misconfiguration surfaces in the admin preview. */
function buildNatBlock(vpc: VpcDerivations): FirewallBlock {
  const base = {
    id: 'nat-forwarding',
    title: 'NAT & Forwarding (VPC)',
    vpcOnly: true,
  } as const;

  if (!vpc.natEgress || !vpc.oob || !vpc.oobPrefix) {
    // Name the specific missing input so the admin warning is actionable
    // rather than a generic "no commands".
    const missing: string[] = [];
    if (!vpc.oob) missing.push('no interface tagged `oob`');
    if (!vpc.natEgress) missing.push('no interface tagged `oob-upstream`');
    // oobPrefix only resolves once an oob interface exists; skip it as redundant
    // when the oob tag itself is what's missing.
    if (vpc.oob && !vpc.oobPrefix) missing.push("the `oob` interface's IP has no containing prefix in IPAM");
    return {
      ...base,
      description: `VPC network, but NAT/forwarding can't be rendered: ${missing.join('; ')}. Tag the OOB and upstream interfaces (and confirm the OOB subnet exists in IPAM), then re-render.`,
      rules: [],
    };
  }

  const egress = vpc.natEgress;
  const natCidrs = [...new Set([vpc.oobPrefix.prefix, ...VPC_NAT_EXTRA_SUBNETS])];

  const natRules: FirewallRule[] = [];
  for (const cidr of natCidrs) {
    natRules.push({
      kind: 'iptables',
      table: 'nat',
      chain: 'POSTROUTING',
      rule: `-s ${cidr} ! -d ${cidr} -o ${egress} -j MASQUERADE`,
      comment: `NAT masquerade for ${cidr}`,
    });
    // copied from datacenter-control-center tools/bridge-firewall: inserted at the FORWARD head since docker forces a
    // DROP policy, and matched on the subnet alone since it can arrive on a non-`oob` interface via an L3 switch
    natRules.push({
      kind: 'iptables',
      chain: 'FORWARD',
      insertAt: 1,
      rule: `-s ${cidr} -j ACCEPT`,
      comment: `Forward ${cidr} out`,
    });
    natRules.push({
      kind: 'iptables',
      chain: 'FORWARD',
      insertAt: 1,
      rule: `-d ${cidr} -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT`,
      comment: `Forward established return for ${cidr}`,
    });
  }

  return {
    ...base,
    description: `NAT masquerade and FORWARD rules for ${natCidrs.join(', ')}, egressing ${egress}. Always raw iptables — ufw cannot express them. Installed as the ${VPC_NAT_SERVICE} systemd service, ordered after docker and netbird since both flush iptables at boot; FORWARD accepts go at the chain head because docker forces its policy to DROP.`,
    rules: [
      {
        kind: 'boot-script',
        name: VPC_NAT_SERVICE,
        rules: natRules,
        // Written as the Description= of a unit file on devices; it must keep its bytes.
        comment: 'Hydra bridge VPC NAT (reapplied after docker/netbird)',
      },
    ],
  };
}
