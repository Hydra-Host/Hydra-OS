// FirewallRuleset -> `setup.applyFirewall` input, or the list of inputs that are missing.
// A plan that drops reachability silently is refused, never mapped lossily.

import type {
  PluginFirewallApplyMissingCode,
  PluginFirewallApplyMissingInput,
  PluginFirewallApplyPayload,
  PluginFirewallApplyRule,
  PluginRenderFirewallApplyPayloadResult,
} from '@hydrahost/plugin-sdk';
import {
  FIREWALL_COMMENT_MAX_LENGTH,
  FIREWALL_COMMENT_PATTERN,
  FIREWALL_TRIAL_TIMEOUT_DEFAULT_S,
  FirewallInterfaceName,
  setupCatalog,
} from '@repo/zctrl-agent-protocol';
import { OVERLAY_IFACE_NAME } from '../../common/netbird-overlay';
import type { DeviceContext } from '../device-context/device-context.types';
import {
  deriveOverlayVpnInterface,
  deriveVpc,
  deriveZctrlNetworkPrefixes,
  planFirewallRuleset,
  planOptionsFor,
  type FirewallPlanOptions,
} from './planner';
import type { FirewallAction, FirewallProto, FirewallRule, FirewallRuleset } from './types';

const applyFirewallInput = setupCatalog['setup.applyFirewall'].input;

// no strictNullChecks makes zod's inferred types all-optional, so the SDK's hand-written shapes are used
export type FirewallApplyPayload = PluginFirewallApplyPayload;
export type FirewallApplyMissingCode = PluginFirewallApplyMissingCode;
export type FirewallApplyMissingInput = PluginFirewallApplyMissingInput;
export type FirewallApplyPayloadResult = PluginRenderFirewallApplyPayloadResult;
type NatMasquerade = FirewallApplyPayload['nat_masquerade'][number];

const OVERLAY_PASS =
  "pass at the head, for wt0 too (the plan leads with it whatever the inventory holds); that traffic skips the hub's service-port denies and the list default, and NetBird and the host rules decide it";

/** What the mapper does with each planner rule kind. */
export const FIREWALL_RULE_KIND_DISPOSITIONS: Record<FirewallRule['kind'], string> = {
  named: 'refused: an app profile has no typed form',
  port: 'typed rule in incoming',
  from: `typed rule in incoming; an allow on the overlay interface is ${OVERLAY_PASS}`,
  interface: `typed rule in incoming (direction in; an allow on the overlay interface is ${OVERLAY_PASS}); refused for direction out`,
  route: `typed rule in routed, with no out interface meaning any; an allow in on the overlay interface is ${OVERLAY_PASS}`,
  default: 'incoming/routed default (allow is pass, deny is drop); outgoing allow dropped, outgoing deny refused',
  reset: 'dropped: the agent replaces the whole ruleset',
  logging: 'dropped: no effect on reachability',
  enable: 'dropped: the agent enables and persists the ruleset',
  sysctl: 'IPv4 forwarding flag; the IPv6 forwarding key is dropped; any other key refused',
  iptables:
    'NAT masquerade with its excluded destination, or FORWARD accept by source in routed; the conntrack return dropped (the agent baseline covers it); anything else refused',
  shell: 'refused: raw text has no known meaning',
  'boot-script': 'wrapper dropped, nested rules mapped',
};

const ACTION: Partial<Record<FirewallAction, PluginFirewallApplyRule['action']>> = { allow: 'accept', deny: 'drop' };

const CIDR = String.raw`[0-9a-fA-F:.]+/\d{1,3}`;
// the interface name grammar is the protocol's FirewallInterfaceName, checked after the match
const IFACE = String.raw`\S+`;
const MASQUERADE_RE = new RegExp(`^-s (${CIDR}) ! -d (${CIDR}) -o (${IFACE}) -j MASQUERADE$`);
const FORWARD_FROM_RE = new RegExp(`^-s (${CIDR}) -j ACCEPT$`);
const FORWARD_RETURN_RE = new RegExp(`^-d (${CIDR}) -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT$`);

const IPV4_FORWARDING_SYSCTL = 'net.ipv4.ip_forward';
// the agent manages IPv4 forwarding only, so the IPv6 key is checked and dropped
const IPV6_FORWARDING_SYSCTL = 'net.ipv6.conf.all.forwarding';

/** Maps a device's plan to the apply payload, or lists what blocks it. */
export function buildFirewallApplyPayload(ctx: DeviceContext): FirewallApplyPayloadResult {
  const opts = planOptionsFor(ctx);
  const ruleset = planFirewallRuleset(ctx, opts);
  const mapped = mapFirewallRuleset(ruleset, deriveOverlayVpnInterface(ctx));
  const missing = [...findMissingInputs(ctx, ruleset, opts), ...mapped.issues];
  if (missing.length > 0) return { ok: false, missing };

  const payload: FirewallApplyPayload = {
    apply: false,
    trial_timeout_s: FIREWALL_TRIAL_TIMEOUT_DEFAULT_S,
    protected_interface: ctx.device.hubPathInterface,
    incoming: mapped.incoming,
    incoming_default: mapped.incomingDefault,
    routed: mapped.routed,
    routed_default: mapped.routedDefault,
    nat_masquerade: mapped.nat,
    forwarding: { ipv4: mapped.ipv4 },
  };
  // the protocol schema has no transforms, so a successful parse leaves the payload unchanged
  const parsed = applyFirewallInput.safeParse(payload);
  if (!parsed.success) {
    // zod messages can echo input values, so only the issue code and path are reported
    return {
      ok: false,
      missing: parsed.error.issues.map((issue) => ({
        code: 'payload_schema_invalid',
        message: `the payload fails the protocol schema (${issue.code})`,
        path: issue.path.join('.'),
        detail: issue.code,
      })),
    };
  }
  return { ok: true, payload };
}

function findMissingInputs(
  ctx: DeviceContext,
  ruleset: FirewallRuleset,
  opts: FirewallPlanOptions,
): FirewallApplyMissingInput[] {
  const missing: FirewallApplyMissingInput[] = [];
  const zctrlPrefixes = deriveZctrlNetworkPrefixes(ctx, opts);
  if (zctrlPrefixes.length === 0) {
    missing.push({
      code: 'no_zctrl_networks',
      message:
        'no interface holds an IP in a primary or management prefix, no l3-route IP reaches one, and the roleless zone network fallback found none: it leaves out the hub path, oob and oob-upstream interfaces, refuses when a candidate network has a gateway that is not this device or a VLAN layout it cannot separate, leaves out container, tunnel and overlay interfaces, and takes nothing when an address or the hub path is unclear',
    });
  }
  if (ruleset.isVpc) {
    const vpc = deriveVpc(ctx, zctrlPrefixes);
    if (!vpc.natEgress) {
      missing.push({ code: 'vpc_oob_upstream_interface_untagged', message: 'no interface is tagged oob-upstream' });
    }
    // a VPC without an oob link has nothing to masquerade: the NAT list stays empty
    if (vpc.oob && !vpc.oobPrefix) {
      missing.push({
        code: 'vpc_oob_prefix_missing',
        message: 'the oob interface has no IP inside a prefix known to IPAM',
      });
    }
  }
  if (!ctx.device.hubPathInterface) {
    missing.push({ code: 'no_hub_path_interface', message: 'no hub-path interface is recorded for the device' });
  }
  return missing;
}

export interface MappedFirewallRuleset {
  incoming: PluginFirewallApplyRule[];
  routed: PluginFirewallApplyRule[];
  nat: NatMasquerade[];
  incomingDefault?: 'pass' | 'drop';
  routedDefault?: 'pass' | 'drop';
  ipv4?: boolean;
  issues: FirewallApplyMissingInput[];
}

/** Maps every rule of the plan; exported so the kind-by-kind dispositions can be tested alone. */
export function mapFirewallRuleset(ruleset: FirewallRuleset, overlay: string | null): MappedFirewallRuleset {
  const acc: MappedFirewallRuleset = { incoming: [], routed: [], nat: [], issues: [] };
  for (const block of ruleset.blocks) {
    block.rules.forEach((rule, i) => visit(rule, `blocks.${block.id}.rules.${i}`, acc, overlay));
  }
  // overlay allows return to the host chains so NetBird decides; they run first, in plan order
  acc.incoming = passFirst(acc.incoming);
  acc.routed = passFirst(acc.routed);

  if (acc.incomingDefault === undefined) {
    acc.issues.push({ code: 'default_unset', message: 'the plan sets no incoming default', path: 'incoming_default' });
  }
  if (acc.routedDefault === undefined) {
    acc.issues.push({ code: 'default_unset', message: 'the plan sets no routed default', path: 'routed_default' });
  }
  if (acc.ipv4 === undefined) {
    acc.issues.push({
      code: 'forwarding_unset',
      message: 'the plan sets no ipv4 forwarding',
      path: 'forwarding.ipv4',
    });
  }
  return acc;
}

function passFirst(rules: PluginFirewallApplyRule[]): PluginFirewallApplyRule[] {
  return [...rules.filter((r) => r.action === 'pass'), ...rules.filter((r) => r.action !== 'pass')];
}

function refuse(acc: MappedFirewallRuleset, path: string, reason: string): void {
  acc.issues.push({ code: 'unmappable_rule', message: reason, path });
}

function visit(rule: FirewallRule, path: string, acc: MappedFirewallRuleset, overlay: string | null): void {
  switch (rule.kind) {
    case 'reset':
    case 'logging':
    case 'enable':
      return;
    case 'boot-script':
      rule.rules.forEach((nested, i) => visit(nested, `${path}.rules.${i}`, acc, overlay));
      return;
    case 'named':
    case 'shell':
      refuse(acc, path, `a ${rule.kind} rule has no typed form`);
      return;
    case 'port':
      addTyped(acc, acc.incoming, path, rule, {}, false, null);
      return;
    case 'from':
      addTyped(acc, acc.incoming, path, rule, { source: rule.src, in_interface: rule.iface }, true, overlay);
      return;
    case 'interface':
      if (rule.direction === 'out') {
        refuse(acc, path, 'the agent never changes outgoing traffic');
        return;
      }
      addTyped(acc, acc.incoming, path, rule, { in_interface: rule.iface }, true, overlay);
      return;
    case 'route':
      addTyped(
        acc,
        acc.routed,
        path,
        rule,
        { in_interface: rule.inIface, out_interface: rule.outIface },
        true,
        overlay,
      );
      return;
    case 'default':
      visitDefault(rule, path, acc);
      return;
    case 'sysctl':
      visitSysctl(rule, path, acc);
      return;
    case 'iptables':
      visitIptables(rule, path, acc);
      return;
  }
}

function visitDefault(
  rule: Extract<FirewallRule, { kind: 'default' }>,
  path: string,
  acc: MappedFirewallRuleset,
): void {
  // the agent has no terminal default accept: allow falls through to the host chains
  const policy = rule.policy === 'allow' ? 'pass' : 'drop';
  if (rule.direction === 'incoming') acc.incomingDefault = policy;
  else if (rule.direction === 'routed') acc.routedDefault = policy;
  else if (policy === 'drop') refuse(acc, path, 'the agent never changes outgoing traffic');
}

function visitSysctl(rule: Extract<FirewallRule, { kind: 'sysctl' }>, path: string, acc: MappedFirewallRuleset): void {
  const known = [IPV4_FORWARDING_SYSCTL, IPV6_FORWARDING_SYSCTL].includes(rule.key);
  if (!known || (rule.value !== '0' && rule.value !== '1')) {
    refuse(acc, path, 'only the two forwarding sysctls with a 0 or 1 value have a typed form');
    return;
  }
  if (rule.key === IPV4_FORWARDING_SYSCTL) acc.ipv4 = rule.value === '1';
}

function visitIptables(
  rule: Extract<FirewallRule, { kind: 'iptables' }>,
  path: string,
  acc: MappedFirewallRuleset,
): void {
  const table = rule.table ?? 'filter';
  const comment = sanitizeComment(rule.comment);

  if (table === 'nat' && rule.chain === 'POSTROUTING' && rule.insertAt === undefined) {
    const m = MASQUERADE_RE.exec(rule.rule);
    if (
      m?.[1] !== undefined &&
      m[2] !== undefined &&
      m[3] !== undefined &&
      FirewallInterfaceName.safeParse(m[3]).success
    ) {
      acc.nat.push({ source: m[1], out_interface: m[3], exclude_destination: m[2] });
      return;
    }
  }

  if (table === 'filter' && rule.chain === 'FORWARD') {
    // skipped on purpose: the agent baseline accepts ESTABLISHED/RELATED, and a typed destination accept opens new flows
    if (FORWARD_RETURN_RE.test(rule.rule)) return;
    const from = FORWARD_FROM_RE.exec(rule.rule);
    if (from?.[1] !== undefined && (rule.insertAt === undefined || rule.insertAt === 1)) {
      const typed: PluginFirewallApplyRule = { action: 'accept', protocol: 'any', source: from[1] };
      if (comment) typed.comment = comment;
      // insertAt 1 puts the rule ahead of everything already in the chain, as iptables does
      if (rule.insertAt === 1) acc.routed.unshift(typed);
      else acc.routed.push(typed);
      return;
    }
  }

  refuse(acc, path, 'this iptables rule is not one of the NAT or FORWARD shapes with a typed form');
}

interface Match {
  source?: string;
  in_interface?: string;
  out_interface?: string;
}

type PortedRule = { action: FirewallAction; port?: string; proto?: FirewallProto; comment?: string };

function addTyped(
  acc: MappedFirewallRuleset,
  list: PluginFirewallApplyRule[],
  path: string,
  rule: PortedRule,
  match: Match,
  portOptional: boolean,
  overlay: string | null,
): void {
  let action = ACTION[rule.action];
  if (!action) {
    refuse(acc, path, `the ${rule.action} action has no typed form`);
    return;
  }
  // wt0 is NetBird's interface by name, so its allow is a pass even where the inventory has no such row
  const onOverlay =
    match.in_interface !== undefined && (match.in_interface === overlay || match.in_interface === OVERLAY_IFACE_NAME);
  if (action === 'drop' && onOverlay) {
    // the overlay pass leads the list, so this drop could never match
    refuse(acc, path, 'a drop on the overlay interface would sit behind its pass');
    return;
  }
  if (action === 'accept' && onOverlay) action = 'pass';
  // an empty port on a rule with an optional port means all ports, as the ufw and iptables builders read it
  const allPorts = portOptional && (rule.port === undefined || rule.port === '');
  const ports = allPorts ? undefined : parsePorts(rule.port ?? '');
  if (ports === null) {
    refuse(acc, path, 'the port is not a number, a range or a comma list of them');
    return;
  }
  const comment = sanitizeComment(rule.comment);
  // ufw matches tcp and udp when a port has no protocol
  const protocols: PluginFirewallApplyRule['protocol'][] = rule.proto ? [rule.proto] : ports ? ['tcp', 'udp'] : ['any'];
  for (const protocol of protocols) {
    const typed: PluginFirewallApplyRule = { action, protocol };
    if (ports) typed.ports = ports;
    if (match.source) typed.source = match.source;
    if (match.in_interface) typed.in_interface = match.in_interface;
    if (match.out_interface) typed.out_interface = match.out_interface;
    if (comment) typed.comment = comment;
    list.push(typed);
  }
}

function parsePorts(spec: string): NonNullable<PluginFirewallApplyRule['ports']> | null {
  const ports: NonNullable<PluginFirewallApplyRule['ports']> = [];
  for (const part of spec.split(',')) {
    const m = /^(\d{1,5})(?::(\d{1,5}))?$/.exec(part.trim());
    if (!m?.[1]) return null;
    ports.push(m[2] === undefined ? Number(m[1]) : { from: Number(m[1]), to: Number(m[2]) });
  }
  return ports;
}

/** Keeps the protocol's comment alphabet; other characters become spaces. */
export function sanitizeComment(comment: string | undefined): string | undefined {
  const clean = Array.from(comment ?? '', (ch) => (FIREWALL_COMMENT_PATTERN.test(ch) ? ch : ' '))
    .join('')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, FIREWALL_COMMENT_MAX_LENGTH)
    .trim();
  return clean === '' ? undefined : clean;
}
