/** The plan -> `setup.applyFirewall` payload mapper: complete inventories carry the planner's content, incomplete
 * ones return no payload and a missing list. Fixtures cover flat and VPC zone controllers, prefix roles, OOB tags and interfaces. */
import { InterfaceType, IpStatus, PrefixStatus, ZoneNetworkType } from '@repo/database';
import { setupCatalog } from '@repo/zctrl-agent-protocol';
import { describe, expect, it, vi } from 'vitest';
import type { DeviceContext } from '../../device-context/device-context.types';
import {
  FIREWALL_RULE_KIND_DISPOSITIONS,
  buildFirewallApplyPayload,
  mapFirewallRuleset,
  sanitizeComment,
  type FirewallApplyPayload,
} from '../apply-payload';
import { serializeRule } from '../builders';
import { deriveOverlayVpnInterface, deriveZctrlNetworkPrefixes, planFirewallRuleset, planOptionsFor } from '../planner';
import type { FirewallRule, FirewallRuleset } from '../types';
import { buildContext, type CtxFix, type IpFix } from './context-fixture';

vi.mock('../planner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../planner')>();
  return { ...actual, planFirewallRuleset: vi.fn(actual.planFirewallRuleset) };
});

vi.mock('../constants', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../constants')>()),
  HYDRA_DATACENTER_SUBNETS: ['203.0.113.0/24'],
}));

const HUB_PATH = 'eno1';
const WT0 = { name: 'wt0', type: InterfaceType.VIRTUAL } as const;

const NETBIRD_LEAD = { action: 'pass', protocol: 'any', in_interface: 'wt0', comment: 'Netbird' };

const FLAT_COMPLETE: CtxFix = {
  hubPathInterface: HUB_PATH,
  interfaces: [
    { name: 'enp1s0', ips: [{ id: 'ip-1', address: '10.0.0.5/24', prefixId: 'p-primary' }] },
    { name: 'enp2s0', ips: [{ id: 'ip-2', address: '10.1.0.5/24', prefixId: 'p-mgmt' }] },
    WT0,
  ],
  prefixes: [
    { id: 'p-primary', cidr: '10.0.0.0/24', roleSlug: 'primary' },
    { id: 'p-mgmt', cidr: '10.1.0.0/24', roleSlug: 'management' },
  ],
};
const FLAT_ROLELESS: CtxFix = {
  ...FLAT_COMPLETE,
  prefixes: [
    { id: 'p-primary', cidr: '10.0.0.0/24' },
    { id: 'p-mgmt', cidr: '10.1.0.0/24' },
  ],
};
const FLAT_NO_INTERFACES: CtxFix = { ...FLAT_COMPLETE, interfaces: [] };

const VPC_COMPLETE: CtxFix = {
  networkType: ZoneNetworkType.VPC,
  hubPathInterface: HUB_PATH,
  interfaces: [
    { name: 'enp1s0', ips: [{ id: 'ip-b', address: '10.2.0.5/16', prefixId: 'p-zctrl' }] },
    { name: 'enp2s0', ips: [{ id: 'ip-m', address: '10.3.0.5/16', prefixId: 'p-bmc' }] },
    { name: 'eno2', tags: ['oob'], ips: [{ id: 'ip-o', address: '10.100.0.2/16', prefixId: 'p-oob' }] },
    { name: 'eno1', tags: ['oob-upstream'], ips: [{ id: 'ip-u', address: '172.16.0.2/24', prefixId: 'p-up' }] },
    WT0,
  ],
  prefixes: [
    { id: 'p-zctrl', cidr: '10.2.0.0/16', roleSlug: 'primary' },
    { id: 'p-bmc', cidr: '10.3.0.0/16', roleSlug: 'management' },
    { id: 'p-oob', cidr: '10.100.0.0/16' },
    { id: 'p-up', cidr: '172.16.0.0/24' },
  ],
};
const withoutRoles = (fix: CtxFix): CtxFix => ({
  ...fix,
  prefixes: fix.prefixes?.map((p) => ({ id: p.id, cidr: p.cidr })),
});
const withoutTags = (fix: CtxFix): CtxFix => ({
  ...fix,
  interfaces: fix.interfaces.map(({ tags: _tags, ...iface }) => iface),
});
const VPC_ROLELESS_WITH_TAGS = withoutRoles(VPC_COMPLETE);
const VPC_ROLELESS_NO_TAGS = withoutTags(VPC_ROLELESS_WITH_TAGS);
const VPC_ROLES_NO_TAGS = withoutTags(VPC_COMPLETE);
const VPC_NO_INTERFACES: CtxFix = { ...VPC_COMPLETE, interfaces: [] };

function build(fix: CtxFix) {
  return buildFirewallApplyPayload(buildContext(fix));
}

function payloadOf(fix: CtxFix): FirewallApplyPayload {
  const result = build(fix);
  if ('missing' in result) throw new Error(`expected a payload, got ${result.missing.map((m) => m.code).join(', ')}`);
  return result.payload;
}

// The hub never sends allow_ssh_lockout; the agent schema defaults it to false.
function parseOnAgent(payload: FirewallApplyPayload) {
  return setupCatalog['setup.applyFirewall'].input.parse(payload);
}

function missingCodes(fix: CtxFix): string[] {
  const result = build(fix);
  if (!('missing' in result)) throw new Error('expected a missing list, got a payload');
  return result.missing.map((m) => m.code).sort();
}

/** The planner's own rules for a zone controller, boot scripts flattened. */
function plannedRules(ctx: DeviceContext): FirewallRule[] {
  return planFirewallRuleset(ctx, planOptionsFor(ctx))
    .blocks.flatMap((b) => b.rules)
    .flatMap((r) => (r.kind === 'boot-script' ? r.rules : [r]));
}

function actionOf(rule: FirewallRule): string {
  return 'action' in rule ? rule.action : '';
}

function expectMatchesPlanner(fix: CtxFix) {
  const ctx = buildContext(fix);
  const payload = payloadOf(fix);
  const planned = plannedRules(ctx);
  const overlay = deriveOverlayVpnInterface(ctx);
  // an allow on the overlay or on wt0 is a pass at the head, in plan order
  const isOverlayAllow = (action: string, iface: string | undefined) =>
    action === 'allow' && iface !== undefined && (iface === overlay || iface === 'wt0');
  expect(payload.incoming[0]).toEqual(NETBIRD_LEAD);
  expect(payload.routed[0]).toEqual(NETBIRD_LEAD);
  const incomingGot = payload.incoming;
  const routedGot = payload.routed;

  const incomingIface = (r: FirewallRule) => (r.kind === 'from' || r.kind === 'interface' ? r.iface : undefined);
  const plannedIncoming = planned.filter(
    (r) => r.kind === 'from' || r.kind === 'port' || (r.kind === 'interface' && r.direction === 'in'),
  );
  const incoming = [
    ...plannedIncoming.filter((r) => isOverlayAllow(actionOf(r), incomingIface(r))),
    ...plannedIncoming.filter((r) => !isOverlayAllow(actionOf(r), incomingIface(r))),
  ];
  expect(incomingGot).toHaveLength(incoming.length);
  incoming.forEach((rule, i) => {
    const got = incomingGot[i];
    if (rule.kind !== 'from' && rule.kind !== 'port' && rule.kind !== 'interface') throw new Error('unreachable');
    const passed = isOverlayAllow(rule.action, incomingIface(rule));
    expect(got?.action).toBe(passed ? 'pass' : rule.action === 'allow' ? 'accept' : 'drop');
    expect(got?.source).toBe(rule.kind === 'from' ? rule.src : undefined);
    expect(got?.in_interface).toBe(rule.kind === 'port' ? undefined : rule.iface);
    const port = 'port' in rule ? rule.port : undefined;
    expect(got?.ports).toEqual(port ? [Number(port)] : undefined);
    expect(got?.protocol).toBe(('proto' in rule ? rule.proto : undefined) ?? 'any');
  });

  const routes = planned.filter((r) => r.kind === 'route');
  const passRoutes = routes.filter((r) => isOverlayAllow(r.action, r.inIface));
  const otherRoutes = routes.filter((r) => !isOverlayAllow(r.action, r.inIface));
  // the planner's source accepts are head-inserted, so the last one ends up first; its conntrack returns are not sent
  const forwardAccepts = planned
    .filter((r) => r.kind === 'iptables' && r.chain === 'FORWARD' && r.rule.startsWith('-s '))
    .reverse();
  expect(routedGot).toHaveLength(routes.length + forwardAccepts.length);
  expect(routedGot.slice(passRoutes.length, passRoutes.length + forwardAccepts.length).map((r) => r.source)).toEqual(
    forwardAccepts.map((r) => (r.kind === 'iptables' ? r.rule.split(' ')[1] : '')),
  );
  expect(payload.routed.some((r) => r.destination !== undefined && r.source === undefined)).toBe(false);
  expect(
    routedGot.filter((r) => r.in_interface !== undefined).map((r) => [r.action, r.in_interface, r.out_interface]),
  ).toEqual([
    ...passRoutes.map((r) => ['pass', r.inIface, r.outIface]),
    ...otherRoutes.map((r) => [r.action === 'allow' ? 'accept' : 'drop', r.inIface, r.outIface]),
  ]);

  const masquerades = planned.filter((r) => r.kind === 'iptables' && r.rule.endsWith('MASQUERADE'));
  expect(payload.nat_masquerade).toHaveLength(masquerades.length);
  masquerades.forEach((rule, i) => {
    const nat = payload.nat_masquerade[i];
    expect(
      rule.kind === 'iptables' && rule.rule.startsWith(`-s ${nat?.source} ! -d ${nat?.exclude_destination} `),
    ).toBe(true);
  });

  const expectedDefault = (direction: string) => {
    const rule = planned.find((r) => r.kind === 'default' && r.direction === direction);
    if (rule?.kind !== 'default') return undefined;
    return rule.policy === 'allow' ? 'pass' : 'drop';
  };
  expect(payload.incoming_default).toBe(expectedDefault('incoming'));
  expect(payload.routed_default).toBe(expectedDefault('routed'));
  return payload;
}

/** Each list holds exactly one wt0 rule, a pass, first; no other rule passes. */
function expectOverlayPassesLeadEveryList(payload: FirewallApplyPayload) {
  for (const list of [payload.incoming, payload.routed]) {
    expect(list.filter((r) => r.in_interface === 'wt0')).toEqual([NETBIRD_LEAD]);
    expect(list[0]).toEqual(NETBIRD_LEAD);
    expect(list.filter((r) => r.action === 'pass')).toHaveLength(1);
  }
  // ordinary rules stay accept: source networks, SSH and the NAT source accepts
  expect(
    payload.incoming.filter((r) => r.source !== undefined && r.action !== 'drop').every((r) => r.action === 'accept'),
  ).toBe(true);
  expect(payload.routed.filter((r) => r.source !== undefined).every((r) => r.action === 'accept')).toBe(true);
}

describe('buildFirewallApplyPayload — complete inventories', () => {
  it('flat: carries the planner rules, protected by the hub-path interface', () => {
    const payload = expectMatchesPlanner(FLAT_COMPLETE);

    expect(payload.apply).toBe(false);
    expect(payload.trial_timeout_s).toBe(120);
    expect(payload.protected_interface).toBe(HUB_PATH);
    expect(payload.incoming_default).toBe('drop');
    expect(payload.routed_default).toBe('pass');
    expect(payload.routed.filter((r) => r.destination !== undefined)).toEqual([]);
    expect(payload.forwarding).toEqual({ ipv4: true });
    expect(payload.nat_masquerade).toEqual([]);

    const deny = payload.incoming.filter((r) => r.action === 'drop');
    expect(deny).toHaveLength(13); // 5 UFM ports from each of 2 zone controller networks, and SSH from both and the datacenter subnet
    expect(payload.incoming).toContainEqual(
      expect.objectContaining({ action: 'accept', source: '10.0.0.0/24', protocol: 'any' }),
    );
    expect(payload.incoming).toContainEqual(expect.objectContaining({ action: 'accept', source: '203.0.113.0/24' }));
    expect(payload.incoming[0]).toMatchObject({ action: 'pass', in_interface: 'wt0' });
    // A zone controller takes SSH on the overlay only, never from any source or subnet.
    expect(payload.incoming.filter((r) => r.action === 'accept' && r.ports?.includes(22) && !r.source)).toEqual([]);
    expectOverlayPassesLeadEveryList(payload);
    expect(payload.routed.map((r) => [r.action, r.in_interface, r.out_interface])).toEqual([
      ['pass', 'wt0', undefined],
    ]);
  });

  it('vpc: carries denies, anti-spoof, DRBD, WireGuard, SSH, NetBird and NAT', () => {
    const payload = expectMatchesPlanner(VPC_COMPLETE);

    expect(payload.incoming.filter((r) => r.action === 'drop' && r.ports)).toHaveLength(17);
    expect(payload.incoming.filter((r) => r.action === 'drop' && !r.ports)).toEqual([
      expect.objectContaining({ in_interface: 'eno1', source: '10.2.0.0/16' }),
      expect.objectContaining({ in_interface: 'eno1', source: '10.3.0.0/16' }),
    ]);
    expect(payload.incoming.filter((r) => r.ports?.[0] === 7788).map((r) => r.source)).toEqual([
      '10.100.0.0/16',
      '10.2.0.0/16',
    ]);
    expect(payload.incoming).toContainEqual(
      expect.objectContaining({ action: 'accept', protocol: 'udp', ports: [51820], in_interface: 'eno1' }),
    );
    expect(payload.incoming[0]).toMatchObject({ action: 'pass', in_interface: 'wt0' });
    expectOverlayPassesLeadEveryList(payload);
    expect(payload.nat_masquerade).toEqual([
      { source: '10.100.0.0/16', out_interface: 'eno1', exclude_destination: '10.100.0.0/16' },
      { source: '10.11.0.0/16', out_interface: 'eno1', exclude_destination: '10.11.0.0/16' },
    ]);
    expect(payload.routed_default).toBe('pass');
    // the wt0 pass leads; then the head-inserted source accepts (last cidr first), and no return accept is sent
    expect(payload.routed.slice(1, 3).map((r) => [r.action, r.source, r.destination])).toEqual([
      ['accept', '10.11.0.0/16', undefined],
      ['accept', '10.100.0.0/16', undefined],
    ]);
    expect(payload.routed.slice(1, 3).every((r) => r.protocol === 'any' && r.in_interface === undefined)).toBe(true);
    expect(payload.routed[0]).toEqual(NETBIRD_LEAD);
  });

  it('flat: passes the selected overlay by name, never a literal wt0', () => {
    const fix: CtxFix = {
      ...FLAT_COMPLETE,
      interfaces: FLAT_COMPLETE.interfaces.map((i) => (i.name === 'wt0' ? { ...i, name: 'nb0' } : i)),
    };
    const payload = expectMatchesPlanner(fix);
    expect(payload.incoming.slice(0, 2)).toEqual([
      NETBIRD_LEAD,
      expect.objectContaining({ action: 'pass', in_interface: 'nb0' }),
    ]);
    expect(payload.routed.map((r) => [r.action, r.in_interface])).toEqual([
      ['pass', 'wt0'],
      ['pass', 'nb0'],
      ['pass', 'nb0'],
    ]);
    expect(payload.incoming.filter((r) => r.in_interface === 'nb0' && !r.ports)).toHaveLength(1);
  });

  it('vpc: no routed rule is a destination-only accept for a NAT or OOB network', () => {
    const payload = payloadOf(VPC_COMPLETE);
    const natCidrs = payload.nat_masquerade.map((n) => n.source);
    expect(natCidrs.length).toBeGreaterThan(0);
    const destinationOnly = payload.routed.filter(
      (r) => r.source === undefined && r.destination !== undefined && natCidrs.includes(r.destination),
    );
    expect(destinationOnly).toEqual([]);
    expect(payload.routed.some((r) => r.destination !== undefined && r.source === undefined)).toBe(false);
  });

  it.each([
    ['flat', FLAT_COMPLETE],
    ['vpc', VPC_COMPLETE],
  ])('%s: equals what the protocol schema parses from it', (_name, fix) => {
    const payload = payloadOf(fix);
    expect(parseOnAgent(payload)).toEqual({ ...payload, allow_ssh_lockout: false });
    expect(payload).not.toHaveProperty('allow_ssh_lockout');
  });

  it.each([
    ['flat', FLAT_COMPLETE],
    ['vpc', VPC_COMPLETE],
  ])('%s: carries no shell text and only the protocol alphabet in comments', (_name, fix) => {
    const payload = payloadOf(fix);
    expect(JSON.stringify(payload).match(/ufw|UFW|iptables|sysctl|MASQUERADE|-j /)).toBeNull();
    for (const rule of [...payload.incoming, ...payload.routed]) {
      expect(rule.comment ?? '').toMatch(/^[A-Za-z0-9 _.:/-]*$/);
      expect(rule.comment?.length ?? 0).toBeLessThanOrEqual(64);
    }
  });

  it('keeps the planner order: a network deny precedes its allow', () => {
    const { incoming } = payloadOf(FLAT_COMPLETE);
    const firstDeny = incoming.findIndex((r) => r.action === 'drop' && r.source === '10.0.0.0/24');
    const allow = incoming.findIndex((r) => r.action === 'accept' && r.source === '10.0.0.0/24');
    expect(firstDeny).toBeGreaterThanOrEqual(0);
    expect(allow).toBeGreaterThan(firstDeny);
  });
});

describe('buildFirewallApplyPayload — vpc without an oob link', () => {
  const withoutOob: CtxFix = { ...VPC_COMPLETE, interfaces: VPC_COMPLETE.interfaces.filter((i) => i.name !== 'eno2') };

  it('builds a payload with an empty NAT list and no oob-derived rules', () => {
    const payload = payloadOf(withoutOob);
    expect(payload.nat_masquerade).toEqual([]);
    expect(payload.routed.filter((r) => r.source !== undefined || r.destination !== undefined)).toEqual([]);
    expect(payload.incoming.some((r) => r.source === '10.100.0.0/16')).toBe(false);
    expect(parseOnAgent(payload)).toEqual({ ...payload, allow_ssh_lockout: false });
  });

  it('is the same payload with the oob link restored, less everything derived from it', () => {
    const full = payloadOf(VPC_COMPLETE);
    expect(full.nat_masquerade.length).toBeGreaterThan(0);
    expect(payloadOf(withoutOob).incoming.length).toBeLessThan(full.incoming.length);
  });
});

describe('buildFirewallApplyPayload — NetBird pass independent of inventory', () => {
  const withoutWt0 = (fix: CtxFix): CtxFix => ({ ...fix, interfaces: fix.interfaces.filter((i) => i.name !== 'wt0') });

  it.each([
    ['flat', FLAT_COMPLETE],
    ['vpc', VPC_COMPLETE],
  ])('%s: with no wt0 row, pass in on wt0 leads the incoming and routed lists', (_name, fix) => {
    const payload = payloadOf(withoutWt0(fix));
    expect(payload.incoming[0]).toEqual(NETBIRD_LEAD);
    expect(payload.routed[0]).toEqual(NETBIRD_LEAD);
    expect(payload.incoming.filter((r) => r.in_interface === 'wt0')).toHaveLength(1);
    expect(payload.routed.filter((r) => r.in_interface === 'wt0')).toHaveLength(1);
  });

  it.each([
    ['flat', FLAT_COMPLETE],
    ['vpc', VPC_COMPLETE],
  ])('%s: with a wt0 row there is still exactly one wt0 rule per list, first', (_name, fix) => {
    expect(fix.interfaces.some((i) => i.name === 'wt0')).toBe(true);
    expectOverlayPassesLeadEveryList(payloadOf(fix));
  });

  it.each([
    ['flat', FLAT_COMPLETE],
    ['vpc', VPC_COMPLETE],
  ])('%s: the payload is the same with or without a wt0 row', (_name, fix) => {
    expect(payloadOf(withoutWt0(fix))).toEqual(payloadOf(fix));
  });

  it('keeps the planner rule for a differently named overlay row, behind the wt0 pass', () => {
    const fix: CtxFix = {
      ...FLAT_COMPLETE,
      interfaces: FLAT_COMPLETE.interfaces.map((i) => (i.name === 'wt0' ? { ...i, name: 'nb0' } : i)),
    };
    const payload = payloadOf(fix);
    expect(payload.incoming[0]).toEqual(NETBIRD_LEAD);
    expect(payload.incoming[1]).toMatchObject({ action: 'pass', in_interface: 'nb0' });
    expect(payload.routed.map((r) => r.in_interface)).toEqual(['wt0', 'nb0', 'nb0']);
  });
});

describe('buildFirewallApplyPayload — roleless zone networks', () => {
  const SERVER_A = { id: 'p-a', cidr: '10.0.0.0/24' };
  const SERVER_B = { id: 'p-b', cidr: '10.1.0.0/24' };
  const UPLINK = { id: 'p-up', cidr: '192.0.2.0/24', gateway: true };
  const ON_SERVERS: CtxFix['interfaces'] = [
    { name: 'enp1s0', ips: [{ id: 'ip-a', address: '10.0.0.5/24', prefixId: 'p-a' }] },
    { name: 'enp2s0', ips: [{ id: 'ip-b', address: '10.1.0.5/24', prefixId: 'p-b' }] },
  ];
  const UPLINK_IFACE = { name: HUB_PATH, ips: [{ id: 'ip-up', address: '192.0.2.10/24', prefixId: 'p-up' }] };
  // an agent-only zone controller: recorded interfaces, no roles, no wt0 row
  const AGENT_ONLY: CtxFix = {
    hubPathInterface: HUB_PATH,
    interfaces: [...ON_SERVERS, UPLINK_IFACE],
    prefixes: [SERVER_A, SERVER_B, UPLINK],
  };
  const acceptSources = (fix: CtxFix) =>
    payloadOf(fix)
      .incoming.filter((r) => r.action === 'accept' && r.source !== undefined && r.protocol === 'any')
      .map((r) => r.source);
  const mentionsCidr = (fix: CtxFix, cidr: string) =>
    [...payloadOf(fix).incoming, ...payloadOf(fix).routed].some((r) => r.source === cidr || r.destination === cidr);
  /** AGENT_ONLY with one more interface, prefixes and an optional change of hub path. */
  const withExtra = (
    extra: { iface?: CtxFix['interfaces'][number]; prefix?: NonNullable<CtxFix['prefixes']>[number] },
    over: Partial<CtxFix> = {},
  ): CtxFix => ({
    ...AGENT_ONLY,
    interfaces: [...AGENT_ONLY.interfaces, ...(extra.iface ? [extra.iface] : [])],
    prefixes: [...AGENT_ONLY.prefixes!, ...(extra.prefix ? [extra.prefix] : [])],
    ...over,
  });
  const EXTRA_CIDR = '198.51.100.0/24';
  const extraIp = (id = 'ip-x') => [{ id, address: '198.51.100.9/24', prefixId: 'p-x' }];

  it('builds a payload from roleless zone prefixes, leaving the uplink prefix out', () => {
    const payload = payloadOf(AGENT_ONLY);
    expect(acceptSources(AGENT_ONLY)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
    expect(mentionsCidr(AGENT_ONLY, '192.0.2.0/24')).toBe(false);
    // the same denies and allows a role-bearing zone controller network gets
    for (const cidr of ['10.0.0.0/24', '10.1.0.0/24']) {
      expect(payload.incoming.filter((r) => r.action === 'drop' && r.source === cidr)).toHaveLength(6); // 5 internal ports and SSH
    }
    expect(payload.incoming[0]).toEqual(NETBIRD_LEAD);
    expect(parseOnAgent(payload)).toEqual({ ...payload, allow_ssh_lockout: false });
  });

  it('matches the role-bearing payload for the same networks, bar the allow comment', () => {
    const roles: CtxFix = {
      ...AGENT_ONLY,
      prefixes: [{ ...SERVER_A, roleSlug: 'primary' }, { ...SERVER_B, roleSlug: 'management' }, UPLINK],
    };
    // The SSH deny names the primary network by role, which a roleless prefix cannot carry.
    const strip = (fix: CtxFix) =>
      payloadOf(fix)
        .incoming.filter((r) => !r.comment?.startsWith('Block SSH from'))
        .map((r) => ({
          ...r,
          comment: r.comment?.replace(/^(primary|management|zone) network$/, ''),
        }));
    expect(strip(AGENT_ONLY)).toEqual(strip(roles));
  });

  it('never widens operator-curated inventory: with a role-bearing prefix the roleless ones are ignored', () => {
    const fix: CtxFix = { ...AGENT_ONLY, prefixes: [{ ...SERVER_A, roleSlug: 'primary' }, SERVER_B, UPLINK] };
    expect(mentionsCidr(fix, '10.1.0.0/24')).toBe(false);
    expect(acceptSources(fix)).toContain('10.0.0.0/24');
  });

  describe('the hub-path interface', () => {
    it('leaves out its prefix even when it has no gateway', () => {
      const fix: CtxFix = { ...AGENT_ONLY, prefixes: [SERVER_A, SERVER_B, { ...UPLINK, gateway: false }] };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
      expect(mentionsCidr(fix, '192.0.2.0/24')).toBe(false);
    });

    it('maps a VLAN name to its parent row: eno8.300 leaves out the uplink on eno8, with no gateway', () => {
      const uplink = { name: 'eno8', ips: [{ id: 'ip-8', address: '192.0.2.10/24', prefixId: 'p-up' }] };
      const prefixes = [SERVER_A, SERVER_B, { ...UPLINK, gateway: false, vlanVid: 300 }];
      const fix: CtxFix = { hubPathInterface: 'eno8.300', interfaces: [...ON_SERVERS, uplink], prefixes };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
      expect(mentionsCidr(fix, '192.0.2.0/24')).toBe(false);
      expect(missingCodes({ hubPathInterface: 'eno8.300', interfaces: [uplink], prefixes: [prefixes[2]!] })).toEqual([
        'no_zctrl_networks',
      ]);
    });

    const BOND_MEMBERS: CtxFix['interfaces'] = [
      { name: 'bond0', type: InterfaceType.BOND },
      { name: 'eno1', lag: 'bond0', ips: [{ id: 'ip-up', address: '192.0.2.10/24', prefixId: 'p-up' }] },
      { name: 'eno2', lag: 'bond0' },
    ];
    const bondFix = (hubPathInterface: string): CtxFix => ({
      hubPathInterface,
      interfaces: [...ON_SERVERS, ...BOND_MEMBERS],
      prefixes: [
        SERVER_A,
        SERVER_B,
        { ...UPLINK, gateway: false, vlanVid: hubPathInterface === 'bond0' ? undefined : 122 },
      ],
    });

    it.each(['bond0', 'bond0.122'])('maps %s to the bond members: the prefix on a member is left out', (hub) => {
      expect(acceptSources(bondFix(hub))).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
      expect(mentionsCidr(bondFix(hub), '192.0.2.0/24')).toBe(false);
    });

    it('maps a bond with no member rows to the rows that share its MAC', () => {
      const MAC = 'aa:bb:cc:00:00:01';
      const fix: CtxFix = {
        hubPathInterface: 'bond0',
        interfaces: [
          ...ON_SERVERS,
          { name: 'bond0', type: InterfaceType.BOND, mac: MAC },
          { name: 'eno1', mac: MAC, ips: [{ id: 'ip-up', address: '192.0.2.10/24', prefixId: 'p-up' }] },
        ],
        prefixes: [SERVER_A, SERVER_B, { ...UPLINK, gateway: false }],
      };
      expect(mentionsCidr(fix, '192.0.2.0/24')).toBe(false);
      expect(acceptSources(fix)).toContain('10.0.0.0/24');
    });

    it.each(['wt0', 'tun0', 'docker0', 'wt1'])('refuses a hub path on the overlay or host-only device %s', (name) => {
      const type = name === 'wt0' || name === 'wt1' ? InterfaceType.VIRTUAL : undefined;
      const fix: CtxFix = {
        ...AGENT_ONLY,
        hubPathInterface: name,
        interfaces: [...AGENT_ONLY.interfaces, { name, type }],
        // with no gateway the real uplink would be a plain candidate, so only the hub-path rule can refuse
        prefixes: [SERVER_A, SERVER_B, { ...UPLINK, gateway: false }],
      };
      expect(missingCodes(fix)).toEqual(['no_zctrl_networks']);
    });

    describe('a trunk carrier that holds several VLAN addresses', () => {
      const SERVER_VLAN = { id: 'p-s122', cidr: '10.2.0.0/24' };
      const TRUNK_UPLINK = { id: 'p-up', cidr: '198.51.100.0/25', gateway: true, vlanVid: 300 };
      const trunkIps = [
        { id: 'ip-t1', address: '198.51.100.10/25', prefixId: 'p-up' },
        { id: 'ip-t2', address: '10.2.0.1/24', prefixId: 'p-s122' },
      ];
      const ENO2 = { name: 'eno2', ips: [{ id: 'ip-2', address: '10.0.0.1/24', prefixId: 'p-a' }] };
      const vlanRows = (carrier: string) => [
        { name: `${carrier}.300`, type: InterfaceType.VIRTUAL, parent: carrier },
        { name: `${carrier}.122`, type: InterfaceType.VIRTUAL, parent: carrier },
      ];
      const trunk = (serverVid: number | undefined, withVlanRows: boolean, ips: IpFix[] = trunkIps): CtxFix => ({
        hubPathInterface: 'eno8.300',
        interfaces: [{ name: 'eno8', ips }, ENO2, ...(withVlanRows ? vlanRows('eno8') : [])],
        prefixes: [SERVER_A, TRUNK_UPLINK, { ...SERVER_VLAN, vlanVid: serverVid }],
      });
      const bondTrunk = (serverVid: number | undefined, withVlanRows: boolean): CtxFix => ({
        hubPathInterface: 'bond0.300',
        interfaces: [
          { name: 'bond0', type: InterfaceType.BOND },
          { name: 'eno1', lag: 'bond0', ips: trunkIps },
          { name: 'eno3', lag: 'bond0' },
          ENO2,
          ...(withVlanRows ? vlanRows('bond0') : []),
        ],
        prefixes: [SERVER_A, TRUNK_UPLINK, { ...SERVER_VLAN, vlanVid: serverVid }],
      });

      describe.each([
        ['a trunk NIC', trunk],
        ['a bond trunk', bondTrunk],
      ])('%s', (_name, build) => {
        it.each([true, false])('takes the other VLAN as a server network, with agent VLAN rows: %s', (withRows) => {
          const fix = build(122, withRows);
          expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.2.0.0/24']));
          expect(mentionsCidr(fix, '198.51.100.0/25')).toBe(false);
        });

        it.each([true, false])(
          'refuses when the other prefix has no VLAN info, with agent VLAN rows: %s',
          (withRows) => {
            expect(missingCodes(build(undefined, withRows))).toEqual(['no_zctrl_networks']);
          },
        );
      });

      it('refuses an address on the carrier that resolves to no prefix', () => {
        const ips = [trunkIps[0]!, { id: 'ip-t2', address: '10.2.0.1/24' }];
        expect(missingCodes(trunk(122, false, ips))).toEqual(['no_zctrl_networks']);
      });

      it('takes a lone address on an untagged hub-path carrier as the uplink, tagged or not', () => {
        const lone = [{ id: 'ip-t1', address: '198.51.100.10/25', prefixId: 'p-up' }];
        for (const vlanVid of [undefined, 300]) {
          const fix: CtxFix = {
            hubPathInterface: 'eno8',
            interfaces: [{ name: 'eno8', ips: lone }, ENO2],
            prefixes: [SERVER_A, { ...TRUNK_UPLINK, vlanVid }],
          };
          expect(acceptSources(fix)).toContain('10.0.0.0/24');
          expect(mentionsCidr(fix, '198.51.100.0/25')).toBe(false);
        }
      });

      it('rules out both a tagged hub path and an oob VLAN on one carrier, and keeps a third VLAN', () => {
        const fix: CtxFix = {
          hubPathInterface: 'eno9.300',
          interfaces: [
            {
              name: 'eno9',
              ips: [
                { id: 'ip-h', address: '198.51.100.10/25', prefixId: 'p-up' },
                { id: 'ip-o', address: '172.16.5.2/24', prefixId: 'p-oob' },
                { id: 'ip-s', address: '10.2.0.1/24', prefixId: 'p-s122' },
              ],
            },
            { name: 'eno9.50', type: InterfaceType.VIRTUAL, parent: 'eno9', tags: ['oob-upstream'] },
            ENO2,
          ],
          prefixes: [
            SERVER_A,
            { ...TRUNK_UPLINK, gateway: false },
            { id: 'p-oob', cidr: '172.16.5.0/24', vlanVid: 50 },
            { ...SERVER_VLAN, vlanVid: 70 },
          ],
        };
        expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.2.0.0/24']));
        expect(mentionsCidr(fix, '198.51.100.0/25')).toBe(false);
        expect(mentionsCidr(fix, '172.16.5.0/24')).toBe(false);
      });

      it('refuses an untagged hub path whose carrier holds the uplink and a VLAN-less server prefix', () => {
        const fix: CtxFix = {
          hubPathInterface: 'eno1',
          interfaces: [
            {
              name: 'eno1',
              ips: [
                { id: 'ip-1', address: '192.0.2.10/24', prefixId: 'p-up' },
                { id: 'ip-2', address: '10.1.0.5/24', prefixId: 'p-b' },
              ],
            },
            { name: 'eno2', ips: [{ id: 'ip-a', address: '10.0.0.5/24', prefixId: 'p-a' }] },
          ],
          prefixes: [SERVER_A, SERVER_B, UPLINK],
        };
        expect(missingCodes(fix)).toEqual(['no_zctrl_networks']);
      });

      it('refuses an untagged bond hub path whose rows hold the uplink and a tagged server prefix', () => {
        const fix: CtxFix = {
          hubPathInterface: 'bond0',
          interfaces: [
            {
              name: 'bond0',
              type: InterfaceType.BOND,
              ips: [{ id: 'ip-1', address: '192.0.2.10/24', prefixId: 'p-up' }],
            },
            { name: 'eno1', lag: 'bond0', ips: [{ id: 'ip-s', address: '10.2.0.1/24', prefixId: 'p-s122' }] },
            ENO2,
          ],
          prefixes: [SERVER_A, UPLINK, { ...SERVER_VLAN, vlanVid: 122 }],
        };

        expect(missingCodes(fix)).toEqual(['no_zctrl_networks']);
      });

      it('refuses a tagged prefix beside the untagged hub path on a carrier with several prefixes', () => {
        const fix: CtxFix = {
          hubPathInterface: 'eno8',
          interfaces: [{ name: 'eno8', ips: trunkIps }, ENO2],
          prefixes: [SERVER_A, { ...TRUNK_UPLINK, vlanVid: undefined }, { ...SERVER_VLAN, vlanVid: 122 }],
        };
        expect(missingCodes(fix)).toEqual(['no_zctrl_networks']);
      });
    });

    it('resolves an agent-written VLAN row (VIRTUAL, with a parent) to its physical parent', () => {
      const fix: CtxFix = {
        ...AGENT_ONLY,
        hubPathInterface: 'eno1.300',
        interfaces: [...AGENT_ONLY.interfaces, { name: 'eno1.300', type: InterfaceType.VIRTUAL, parent: HUB_PATH }],
        prefixes: [SERVER_A, SERVER_B, { ...UPLINK, vlanVid: 300 }],
      };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
      expect(mentionsCidr(fix, '192.0.2.0/24')).toBe(false);
    });

    it.each([
      ['a name with no row', { ...AGENT_ONLY, hubPathInterface: 'bond0' }],
      ['a VLAN whose parent has no row', { ...AGENT_ONLY, hubPathInterface: 'bond0.122' }],
      [
        'a bond row with no member, MAC match or address',
        {
          ...AGENT_ONLY,
          hubPathInterface: 'bond0',
          interfaces: [...AGENT_ONLY.interfaces, { name: 'bond0', type: InterfaceType.BOND }],
        },
      ],
      [
        'a VLAN row over a bond with no member, MAC match or address',
        {
          hubPathInterface: 'bond0.122',
          interfaces: [
            ...AGENT_ONLY.interfaces,
            { name: 'bond0', type: InterfaceType.BOND },
            { name: 'bond0.122', type: InterfaceType.VIRTUAL, parent: 'bond0' },
          ],
          // no gateway, so only the bond guard can refuse
          prefixes: [SERVER_A, SERVER_B, { ...UPLINK, gateway: false }],
        },
      ],
    ])('yields nothing, so the payload is refused, for %s', (_name, fix) => {
      expect(missingCodes(fix)).toEqual(['no_zctrl_networks']);
    });
  });

  describe('an address on the uplink carrier', () => {
    const OLD_UPLINK = { id: 'ip-old', address: '192.0.2.10/24', prefixId: 'p-up', status: IpStatus.DEPRECATED };
    const NO_GATEWAY = { ...UPLINK, gateway: false };

    it('rules the prefix out for a DEPRECATED uplink address, with the new address on another NIC', () => {
      const fix: CtxFix = {
        hubPathInterface: HUB_PATH,
        interfaces: [
          ...ON_SERVERS,
          { name: HUB_PATH, ips: [OLD_UPLINK] },
          { name: 'eno3', ips: [{ id: 'ip-new', address: '192.0.2.11/24', prefixId: 'p-up' }] },
        ],
        prefixes: [SERVER_A, SERVER_B, NO_GATEWAY],
      };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
      expect(mentionsCidr(fix, '192.0.2.0/24')).toBe(false);
    });

    it('does not refuse for a DEPRECATED address that the carrier layout cannot place', () => {
      const fix: CtxFix = {
        hubPathInterface: 'eno1.300',
        interfaces: [...ON_SERVERS, { name: HUB_PATH, ips: [{ ...OLD_UPLINK, prefixId: 'p-old' }] }],
        prefixes: [SERVER_A, SERVER_B, { id: 'p-old', cidr: '192.0.2.0/24' }],
      };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
    });

    it('rules the prefix out for a RESERVED uplink address', () => {
      const fix: CtxFix = {
        ...AGENT_ONLY,
        interfaces: [...ON_SERVERS, { name: HUB_PATH, ips: [{ ...OLD_UPLINK, status: IpStatus.RESERVED }] }],
      };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
      expect(mentionsCidr(fix, '192.0.2.0/24')).toBe(false);
    });
  });

  describe('address status', () => {
    it.each([IpStatus.RESERVED, IpStatus.DHCP])('treats a %s server address like an ACTIVE one', (status) => {
      const fix: CtxFix = {
        ...AGENT_ONLY,
        interfaces: [
          ON_SERVERS[0]!,
          { name: 'enp2s0', ips: [{ id: 'ip-b', address: '10.1.0.5/24', prefixId: 'p-b', status }] },
          UPLINK_IFACE,
        ],
      };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
    });

    it('accepts both a RESERVED and a DHCP server address next to an ACTIVE one', () => {
      const fix: CtxFix = {
        ...AGENT_ONLY,
        interfaces: [
          ON_SERVERS[0]!,
          { name: 'enp2s0', ips: [{ id: 'ip-b', address: '10.1.0.5/24', prefixId: 'p-b', status: IpStatus.RESERVED }] },
          { name: 'enp3s0', ips: [{ id: 'ip-c', address: '10.2.0.5/24', prefixId: 'p-c', status: IpStatus.DHCP }] },
          UPLINK_IFACE,
        ],
        prefixes: [SERVER_A, SERVER_B, { id: 'p-c', cidr: '10.2.0.0/24' }, UPLINK],
      };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24', '10.2.0.0/24']));
    });

    it('counts a RESERVED gateway IP on the device as its own', () => {
      const fix: CtxFix = {
        ...AGENT_ONLY,
        interfaces: [
          { name: 'enp1s0', ips: [{ id: 'ip-a', address: '10.0.0.5/24', prefixId: 'p-a', status: IpStatus.RESERVED }] },
          ON_SERVERS[1]!,
          UPLINK_IFACE,
        ],
        prefixes: [{ ...SERVER_A, gateway: '10.0.0.5' }, SERVER_B, UPLINK],
      };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
    });
  });

  describe('gateways', () => {
    it('keeps a server prefix whose gateway is one of the device own IPs', () => {
      const fix: CtxFix = { ...AGENT_ONLY, prefixes: [{ ...SERVER_A, gateway: '10.0.0.5' }, SERVER_B, UPLINK] };
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
      expect(mentionsCidr(fix, '192.0.2.0/24')).toBe(false);
    });

    it('does not count a DEPRECATED device IP as the device own', () => {
      const fix: CtxFix = {
        ...AGENT_ONLY,
        interfaces: [
          { name: 'enp1s0', ips: [{ id: 'ip-a', address: '10.0.0.5/24', prefixId: 'p-a' }] },
          {
            name: 'enp3s0',
            ips: [{ id: 'ip-old', address: '10.0.0.1/24', prefixId: 'p-a', status: IpStatus.DEPRECATED }],
          },
          ON_SERVERS[1]!,
          UPLINK_IFACE,
        ],
        prefixes: [{ ...SERVER_A, gateway: '10.0.0.1' }, SERVER_B, UPLINK],
      };
      expect(missingCodes(fix)).toEqual(['no_zctrl_networks']);
    });

    it('refuses the whole fallback for a foreign-gateway prefix off the hub path, with other prefixes eligible', () => {
      const fix = withExtra({
        iface: { name: 'enp9s0', ips: extraIp() },
        prefix: { id: 'p-x', cidr: EXTRA_CIDR, gateway: true },
      });
      expect(missingCodes(fix)).toEqual(['no_zctrl_networks']);
    });

    it('refuses when a server prefix has a foreign gateway, even next to one with no gateway', () => {
      const fix: CtxFix = { ...AGENT_ONLY, prefixes: [{ ...SERVER_A, gateway: true }, SERVER_B, UPLINK] };
      expect(missingCodes(fix)).toEqual(['no_zctrl_networks']);
    });
  });

  describe('left out as a zone network, the rest still accepted', () => {
    it.each([
      ['another zone (never loaded in production)', { zoneId: 'zone-2' }],
      ['no zone (never loaded in production)', { zoneId: null }],
    ])('a prefix of %s', (_name, change) => {
      const fix: CtxFix = { ...AGENT_ONLY, prefixes: [SERVER_A, { ...SERVER_B, ...change }, UPLINK] };
      expect(mentionsCidr(fix, '10.1.0.0/24')).toBe(false);
      expect(acceptSources(fix)).toContain('10.0.0.0/24');
    });

    it('a DEPRECATED IP', () => {
      const fix: CtxFix = {
        ...AGENT_ONLY,
        interfaces: [
          ON_SERVERS[0]!,
          {
            name: 'enp2s0',
            ips: [{ id: 'ip-b', address: '10.1.0.5/24', prefixId: 'p-b', status: IpStatus.DEPRECATED }],
          },
          UPLINK_IFACE,
        ],
      };
      expect(mentionsCidr(fix, '10.1.0.0/24')).toBe(false);
      expect(acceptSources(fix)).toContain('10.0.0.0/24');
    });

    it.each([
      'docker0',
      'docker_gwbridge',
      'veth3f2a9c1',
      'br-3f2a9c',
      'cni0',
      'flannel.1',
      'cali1a2b3c',
      'vxlan0',
      'tun0',
      'tap0',
      'virbr0',
      'lxdbr0',
      'wt1',
    ])('a roleless prefix on the host-only interface %s', (name) => {
      const fix = withExtra({ iface: { name, ips: extraIp() }, prefix: { id: 'p-x', cidr: EXTRA_CIDR } });
      expect(mentionsCidr(fix, EXTRA_CIDR)).toBe(false);
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
    });

    it.each(['br0', 'bridge0', 'wt', 'wtx1', 'enp9s0'])(
      'keeps a roleless prefix on the server interface %s',
      (name) => {
        const fix = withExtra({ iface: { name, ips: extraIp() }, prefix: { id: 'p-x', cidr: EXTRA_CIDR } });
        expect(acceptSources(fix)).toContain(EXTRA_CIDR);
      },
    );

    it('a network that also sits on an excluded interface, with a foreign gateway on it', () => {
      const fix = withExtra({
        iface: { name: 'docker0', ips: extraIp() },
        prefix: { id: 'p-x', cidr: EXTRA_CIDR, gateway: true },
      });
      expect(mentionsCidr(fix, EXTRA_CIDR)).toBe(false);
      expect(acceptSources(fix)).toContain('10.0.0.0/24');
    });
  });

  describe('ambiguous classification refuses the whole fallback', () => {
    const OTHER = { name: 'enp2s0', ips: [{ id: 'ip-b', address: '10.1.0.5/24', prefixId: 'p-b' }] };
    const refused = (prefix: NonNullable<CtxFix['prefixes']>[number], iface: CtxFix['interfaces'][number] = OTHER) =>
      missingCodes({
        ...AGENT_ONLY,
        interfaces: [ON_SERVERS[0]!, iface, UPLINK_IFACE],
        prefixes: [SERVER_A, prefix, UPLINK],
      });

    it.each([
      ['a CONTAINER prefix', { status: PrefixStatus.CONTAINER }],
      ['a RESERVED prefix', { status: PrefixStatus.RESERVED }],
      ['a DEPRECATED prefix', { status: PrefixStatus.DEPRECATED }],
      ['a legacy role', { legacyRole: 'NAT' }],
      ['a prefix role that is not a zone controller one', { roleSlug: 'public' }],
    ])('%s on a candidate interface, next to an eligible network', (_name, change) => {
      expect(refused({ ...SERVER_B, ...change })).toEqual(['no_zctrl_networks']);
    });

    it('a roleless /8 aggregate that contains the interface address', () => {
      expect(refused({ id: 'p-b', cidr: '10.0.0.0/8' })).toEqual(['no_zctrl_networks']);
    });

    it('a prefix wider or narrower than the connected network of the address', () => {
      const wide = { name: 'enp2s0', ips: [{ id: 'ip-b', address: '10.1.0.5/16', prefixId: 'p-b' }] };
      expect(refused(SERVER_B, wide)).toEqual(['no_zctrl_networks']);
      const narrow = { name: 'enp2s0', ips: [{ id: 'ip-b', address: '10.1.0.5/23', prefixId: 'p-b' }] };
      expect(refused(SERVER_B, narrow)).toEqual(['no_zctrl_networks']);
    });

    it('an ACTIVE address that resolves to no prefix, next to an eligible network', () => {
      const unresolved = { name: 'enp2s0', ips: [{ id: 'ip-b', address: '10.1.0.5/24' }] };
      expect(refused(SERVER_B, unresolved)).toEqual(['no_zctrl_networks']);
    });

    it('but not a DEPRECATED address with no prefix, nor an unresolved one on an excluded interface', () => {
      const deprecated = { name: 'enp2s0', ips: [{ id: 'ip-b', address: '10.1.0.5/24', status: IpStatus.DEPRECATED }] };
      expect(acceptSources({ ...AGENT_ONLY, interfaces: [ON_SERVERS[0]!, deprecated, UPLINK_IFACE] })).toContain(
        '10.0.0.0/24',
      );
      const onDocker = { name: 'docker0', ips: [{ id: 'ip-d', address: '172.17.0.1/16' }] };
      expect(acceptSources({ ...AGENT_ONLY, interfaces: [...AGENT_ONLY.interfaces, onDocker] })).toContain(
        '10.0.0.0/24',
      );
    });

    it('but not one that only an excluded interface holds', () => {
      const fix = withExtra({
        iface: { name: 'docker0', ips: extraIp() },
        prefix: { id: 'p-x', cidr: '198.51.0.0/16', status: PrefixStatus.CONTAINER },
      });
      expect(acceptSources(fix)).toEqual(expect.arrayContaining(['10.0.0.0/24', '10.1.0.0/24']));
    });
  });

  describe('oob interfaces', () => {
    // the hub path rides a separate management port, so only the tags keep the oob prefixes out
    const vpcFix = (extra: CtxFix['interfaces'] = [], extraPrefixes: CtxFix['prefixes'] = []): CtxFix => ({
      ...VPC_ROLELESS_WITH_TAGS,
      hubPathInterface: 'eno3',
      interfaces: [
        ...VPC_ROLELESS_WITH_TAGS.interfaces,
        { name: 'eno3', ips: [{ id: 'ip-h', address: '192.0.2.50/24', prefixId: 'p-hub' }] },
        ...extra,
      ],
      prefixes: [
        ...VPC_ROLELESS_WITH_TAGS.prefixes!,
        { id: 'p-hub', cidr: '192.0.2.0/24', gateway: true },
        ...extraPrefixes,
      ],
    });
    const sources = (fix: CtxFix) =>
      payloadOf(fix)
        .incoming.filter((r) => r.action === 'accept' && r.protocol === 'any')
        .map((r) => r.source);

    it('leaves out the prefixes of the oob and oob-upstream interfaces on a vpc zone controller', () => {
      expect(sources(vpcFix())).toEqual(expect.arrayContaining(['10.2.0.0/16', '10.3.0.0/16']));
      for (const cidr of ['10.100.0.0/16', '172.16.0.0/24', '192.0.2.0/24']) {
        expect(sources(vpcFix())).not.toContain(cidr);
      }
    });

    it('leaves out every oob-upstream interface, not only the first', () => {
      const fix = vpcFix(
        [{ name: 'eno4', tags: ['oob-upstream'], ips: [{ id: 'ip-u2', address: '172.16.1.2/24', prefixId: 'p-up2' }] }],
        [{ id: 'p-up2', cidr: '172.16.1.0/24' }],
      );
      expect(sources(fix)).not.toContain('172.16.1.0/24');
      expect(sources(fix)).not.toContain('172.16.0.0/24');
    });

    const ipOn = (id: string, cidr: string, prefixId: string) => [
      { id, address: `${cidr.replace('.0/', '.2/')}`, prefixId },
    ];

    it('leaves out an oob-upstream bond whose member carries the address', () => {
      const fix = vpcFix(
        [
          { name: 'bond1', type: InterfaceType.BOND, tags: ['oob-upstream'] },
          { name: 'eno6', lag: 'bond1', ips: ipOn('ip-m6', '172.16.2.0/24', 'p-m6') },
        ],
        [{ id: 'p-m6', cidr: '172.16.2.0/24' }],
      );
      expect(sources(fix)).not.toContain('172.16.2.0/24');
      expect(sources(fix)).toEqual(expect.arrayContaining(['10.2.0.0/16', '10.3.0.0/16']));
    });

    const bondOob = (memberIps: { id: string; address: string; prefixId: string }[]) =>
      vpcFix(
        [
          { name: 'bond2', type: InterfaceType.BOND, ips: ipOn('ip-b2', '172.16.3.0/24', 'p-b2') },
          { name: 'eno7', lag: 'bond2', tags: ['oob'] },
          { name: 'eno8', lag: 'bond2', ips: memberIps },
        ],
        [
          { id: 'p-b2', cidr: '172.16.3.0/24' },
          { id: 'p-m8', cidr: '172.16.4.0/24' },
        ],
      );

    it('leaves out the bond and the other members of a tagged bond member', () => {
      const fix = bondOob([{ id: 'ip-m8', address: '172.16.3.8/24', prefixId: 'p-b2' }]);
      expect(sources(fix)).not.toContain('172.16.3.0/24');
      expect(sources(fix)).toEqual(expect.arrayContaining(['10.2.0.0/16', '10.3.0.0/16']));
    });

    it('refuses when the rows of an untagged oob device hold two different prefixes', () => {
      expect(() => payloadOf(bondOob(ipOn('ip-m8', '172.16.4.0/24', 'p-m8')))).toThrow(/no_zctrl_networks/);
    });

    describe('an oob VLAN on a trunk carrier', () => {
      const oobTrunk = (oobVid: number | undefined, serverVid: number | undefined, tagRow = true) =>
        vpcFix(
          [
            { name: 'eno9', ips: [...ipOn('ip-c', '172.16.5.0/24', 'p-c'), ...ipOn('ip-s', '172.16.7.0/24', 'p-s')] },
            { name: 'eno9.50', type: InterfaceType.VIRTUAL, parent: 'eno9', tags: tagRow ? ['oob-upstream'] : [] },
            { name: 'eno9.70', type: InterfaceType.VIRTUAL, parent: 'eno9' },
          ],
          [
            { id: 'p-c', cidr: '172.16.5.0/24', vlanVid: oobVid },
            { id: 'p-s', cidr: '172.16.7.0/24', vlanVid: serverVid },
          ],
        );

      it('leaves out the prefix on the tagged VLAN and keeps the other VLAN as a server network', () => {
        expect(sources(oobTrunk(50, 70))).toContain('172.16.7.0/24');
        expect(sources(oobTrunk(50, 70))).not.toContain('172.16.5.0/24');
      });

      it('refuses when the carrier prefixes carry no VLAN info', () => {
        const fix = oobTrunk(undefined, undefined);
        expect(() => payloadOf(fix)).toThrow(/no_zctrl_networks/);
      });
    });

    it('leaves out an untagged oob row that has agent VLAN rows', () => {
      const fix = vpcFix(
        [
          { name: 'eno9', tags: ['oob'], ips: ipOn('ip-c', '172.16.5.0/24', 'p-c') },
          { name: 'eno9.50', type: InterfaceType.VIRTUAL, parent: 'eno9' },
        ],
        [{ id: 'p-c', cidr: '172.16.5.0/24' }],
      );
      expect(sources(fix)).not.toContain('172.16.5.0/24');
      expect(sources(fix)).toEqual(expect.arrayContaining(['10.2.0.0/16', '10.3.0.0/16']));
    });

    it('leaves out every oob interface, not only the first', () => {
      const fix = vpcFix(
        [{ name: 'eno5', tags: ['oob'], ips: [{ id: 'ip-o2', address: '10.101.0.2/16', prefixId: 'p-oob2' }] }],
        [{ id: 'p-oob2', cidr: '10.101.0.0/16' }],
      );
      expect(sources(fix)).not.toContain('10.101.0.0/16');
      expect(sources(fix)).not.toContain('10.100.0.0/16');
    });
  });

  it('a plain plan of an agent-only context holds no zone network allow and no wt0 rule', () => {
    const rules = planFirewallRuleset(buildContext(AGENT_ONLY)).blocks.flatMap((b) => b.rules);
    expect(rules.filter((r) => r.kind === 'from' && r.action === 'allow' && r.comment !== 'Hydra DC')).toEqual([]);
    expect(
      rules.some(
        (r) =>
          (r.kind === 'interface' && r.iface === 'wt0' && r.comment !== 'SSH over overlay') ||
          (r.kind === 'route' && r.inIface === 'wt0'),
      ),
    ).toBe(false);
  });

  it.each([
    ['agent-only flat', AGENT_ONLY],
    ['flat with roles and a wt0 row', FLAT_COMPLETE],
    ['vpc with roles', VPC_COMPLETE],
    ['vpc roleless with tags', VPC_ROLELESS_WITH_TAGS],
  ])('%s: the rendered ruleset and the payload agree on sources and the wt0 lead', (_name, fix) => {
    const ctx = buildContext(fix);
    const payload = payloadOf(fix);
    const rendered = planFirewallRuleset(ctx, planOptionsFor(ctx)).blocks.flatMap((b) => b.rules);

    const renderedSources = rendered
      .filter((r) => r.kind === 'from' && r.action === 'allow' && !r.port && !r.iface)
      .map((r) => (r.kind === 'from' ? r.src : ''));
    const payloadSources = payload.incoming
      .filter((r) => r.action === 'accept' && r.source !== undefined && r.protocol === 'any' && !r.ports)
      .map((r) => r.source);
    expect(payloadSources).toEqual(renderedSources);
    expect(renderedSources.length).toBeGreaterThan(0);

    // both start with allow in on wt0 and route allow in on wt0; the payload spells each as a pass
    const lead = rendered.filter((r) => r.kind !== 'reset').slice(0, 2);
    expect(lead).toEqual([
      { kind: 'interface', action: 'allow', direction: 'in', iface: 'wt0', comment: 'Netbird' },
      { kind: 'route', action: 'allow', inIface: 'wt0', comment: 'Netbird' },
    ]);
    expect(payload.incoming[0]).toEqual(NETBIRD_LEAD);
    expect(payload.routed[0]).toEqual(NETBIRD_LEAD);
  });

  it.each([
    ['agent-only flat', AGENT_ONLY],
    ['flat with roles and a wt0 row', FLAT_COMPLETE],
    ['vpc with roles', VPC_COMPLETE],
    ['vpc roleless with tags', VPC_ROLELESS_WITH_TAGS],
  ])('%s: every forwarding line the tab prints has a counterpart in the payload', (_name, fix) => {
    const ctx = buildContext(fix);
    const payload = payloadOf(fix);
    const rendered = planFirewallRuleset(ctx, planOptionsFor(ctx)).blocks.flatMap((b) => b.rules);
    const printed = rendered.flatMap((r) => [serializeRule(r, 'ufw'), serializeRule(r, 'iptables')]).join('\n');

    const sysctls = rendered.filter((r) => r.kind === 'sysctl');
    expect(sysctls.map((r) => r.key)).toEqual(['net.ipv4.ip_forward']);
    expect(payload.forwarding).toEqual({ ipv4: true });
    expect(printed).not.toMatch(/ipv6\S*forwarding|ip6\S*forward/i);
  });

  it('is a fallback of the plan options only: the role rule alone finds nothing', () => {
    const ctx = buildContext(AGENT_ONLY);
    expect(deriveZctrlNetworkPrefixes(ctx)).toEqual([]);
    expect(deriveZctrlNetworkPrefixes(ctx, { rolelessFallback: true }).map((p) => p.prefix)).toEqual([
      '10.0.0.0/24',
      '10.1.0.0/24',
    ]);
  });
});

describe('buildFirewallApplyPayload — incomplete inventories', () => {
  it.each([
    ['vpc roleless without tags', VPC_ROLELESS_NO_TAGS, ['vpc_oob_upstream_interface_untagged']],
    ['vpc roles without tags', VPC_ROLES_NO_TAGS, ['vpc_oob_upstream_interface_untagged']],
    ['vpc no interfaces', VPC_NO_INTERFACES, ['no_zctrl_networks', 'vpc_oob_upstream_interface_untagged']],
    // the hub-path device has no interface row, so the fallback cannot tell the uplink from a server network
    ['flat roleless, hub path without a row', FLAT_ROLELESS, ['no_zctrl_networks']],
    ['flat no interfaces', FLAT_NO_INTERFACES, ['no_zctrl_networks']],
  ])('%s: no payload, the gap is named', (_name, fix, codes) => {
    expect(build(fix).ok).toBe(false);
    expect(missingCodes(fix)).toEqual([...codes].sort());
  });

  // with the zone and the hub-path row recorded, the roleless rows build: the fallback is on for a payload
  it.each([
    [
      'flat roleless, hub path on a row',
      { ...FLAT_ROLELESS, interfaces: [...FLAT_ROLELESS.interfaces, { name: HUB_PATH }] },
    ],
    ['vpc roleless with tags', VPC_ROLELESS_WITH_TAGS],
  ])('%s: a payload, built from the roleless zone networks', (_name, fix) => {
    expect(build(fix).ok).toBe(true);
    expect(deriveZctrlNetworkPrefixes(buildContext(fix))).toEqual([]);
    expect(payloadOf(fix).incoming).toContainEqual(expect.objectContaining({ action: 'accept', protocol: 'any' }));
  });

  it('flat roleless with the fallback off: no zone controller networks', () => {
    expect(deriveZctrlNetworkPrefixes(buildContext(FLAT_ROLELESS), { rolelessFallback: false })).toEqual([]);
  });

  it('names every exclusion kind of the fallback in the no_zctrl_networks message, as static text', () => {
    const result = build(FLAT_NO_INTERFACES);
    if (!('missing' in result)) throw new Error('expected a refusal');
    const message = result.missing.find((m) => m.code === 'no_zctrl_networks')?.message ?? '';
    for (const kind of [
      'hub path',
      'oob and oob-upstream',
      'gateway that is not this device',
      'VLAN layout it cannot separate',
      'container, tunnel and overlay interfaces',
      'takes nothing when an address or the hub path is unclear',
    ]) {
      expect(message).toContain(kind);
    }
    expect(message).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
  });

  it('refuses a zone controller with no recorded hub-path interface', () => {
    expect(missingCodes({ ...FLAT_COMPLETE, hubPathInterface: null })).toEqual(['no_hub_path_interface']);
    expect(missingCodes({ ...FLAT_COMPLETE, hubPathInterface: '' })).toEqual(['no_hub_path_interface']);
  });

  it('still requires oob-upstream when oob is present, and an untagged upstream is the only gap', () => {
    const fix: CtxFix = {
      ...VPC_COMPLETE,
      interfaces: VPC_COMPLETE.interfaces.map((i) => (i.name === 'eno1' ? { name: 'eno1' } : i)),
    };
    expect(missingCodes(fix)).toEqual(['vpc_oob_upstream_interface_untagged']);
  });

  it('names the oob interface whose IP is in no known prefix', () => {
    const fix: CtxFix = {
      ...VPC_COMPLETE,
      interfaces: VPC_COMPLETE.interfaces.map((i) => (i.name === 'eno2' ? { ...i, ips: [] } : i)),
    };
    expect(missingCodes(fix)).toEqual(['vpc_oob_prefix_missing']);
  });

  it('reports a payload that fails the protocol schema as issue codes and paths', () => {
    const result = build({ ...FLAT_COMPLETE, hubPathInterface: '-secret-iface' });
    if (!('missing' in result)) throw new Error('expected missing');
    expect(result.missing.length).toBeGreaterThan(0);
    for (const m of result.missing) {
      expect(m).toMatchObject({ code: 'payload_schema_invalid', path: 'protected_interface' });
    }
  });

  it('reports each missing input once per gap', () => {
    const result = build(VPC_NO_INTERFACES);
    if (!('missing' in result)) throw new Error('expected missing');
    const codes = result.missing.map((m) => m.code);
    expect(new Set(codes).size).toBe(codes.length);
  });
});

describe('refusals carry no plan or host values', () => {
  const IFACE = 'SENTINELIF0';
  const IPV4 = '192.0.2.77';
  const IPV6 = '2001:db8:5e::1';
  const CIDR = '198.51.100.64/26';
  const RULE = 'SENTINELRULE';
  const SENTINELS = [IFACE, IPV4, IPV6, CIDR, RULE];
  const SHAPE_ONLY = /^[A-Za-z0-9_.]*$/;

  /** Every refusal field must be static text or a path of field names and indexes. */
  function expectValueFree(missing: { code: string; message: string; path?: string; detail?: string }[]) {
    expect(missing.length).toBeGreaterThan(0);
    for (const m of missing) {
      for (const sentinel of SENTINELS) {
        expect(m.message).not.toContain(sentinel);
        expect(m.path ?? '').not.toContain(sentinel);
        expect(m.detail ?? '').not.toContain(sentinel);
      }
      expect(m.message).not.toMatch(/\d+\.\d+\.\d+\.\d+|[0-9a-f]*:[0-9a-f]*:/i);
      expect(m.path ?? '').toMatch(SHAPE_ONLY);
      expect(m.detail ?? '').toMatch(SHAPE_ONLY);
    }
  }

  const refusedOf = (fix: CtxFix) => {
    const result = build(fix);
    if (!('missing' in result)) throw new Error('expected a refusal');
    return result.missing;
  };

  const SENTINEL_INTERFACES: CtxFix['interfaces'] = [
    { name: IFACE, ips: [{ id: 'ip-4', address: `${IPV4}/24`, prefixId: 'p-1' }] },
    { name: 'SENTINELIF1', ips: [{ id: 'ip-6', address: `${IPV6}/64`, prefixId: 'p-2' }] },
  ];
  const SENTINEL_PREFIXES: CtxFix['prefixes'] = [
    { id: 'p-1', cidr: CIDR },
    { id: 'p-2', cidr: '2001:db8:5e::/64' },
  ];

  it('missing inputs: a flat zone controller whose prefixes have no role', () => {
    expectValueFree(
      refusedOf({ hubPathInterface: null, interfaces: SENTINEL_INTERFACES, prefixes: SENTINEL_PREFIXES }),
    );
  });

  it('missing inputs: a vpc zone controller with no tags and a hub path that is not a name', () => {
    expectValueFree(
      refusedOf({
        networkType: ZoneNetworkType.VPC,
        hubPathInterface: '',
        interfaces: SENTINEL_INTERFACES,
        prefixes: SENTINEL_PREFIXES,
      }),
    );
  });

  it('missing inputs: an oob interface whose address is in no known prefix', () => {
    const missing = refusedOf({
      ...VPC_COMPLETE,
      interfaces: [
        ...VPC_COMPLETE.interfaces.filter((i) => i.name !== 'eno2'),
        { name: IFACE, tags: ['oob'], ips: [{ id: 'ip-x', address: `${IPV4}/24` }] },
      ],
    });
    expect(missing.map((m) => m.code)).toEqual(['vpc_oob_prefix_missing']);
    expectValueFree(missing);
  });

  it('mapper refusals: rules that hold sentinel values in every field the mapper reads', () => {
    const m = mapFirewallRuleset(
      {
        deviceId: 'device-1',
        isVpc: false,
        blocks: [
          {
            id: 'b',
            title: 'b',
            vpcOnly: false,
            rules: [
              { kind: 'shell', command: `ufw allow from ${IPV4} ${RULE}` },
              { kind: 'named', action: 'allow', name: RULE },
              { kind: 'port', action: 'limit', port: RULE, proto: 'tcp', comment: RULE },
              { kind: 'port', action: 'allow', port: RULE, proto: 'tcp' },
              { kind: 'from', action: 'reject', src: CIDR, iface: IFACE },
              { kind: 'interface', action: 'allow', direction: 'out', iface: IFACE },
              { kind: 'sysctl', key: RULE, value: RULE },
              { kind: 'iptables', chain: 'INPUT', rule: `-s ${IPV6} -j ${RULE}` },
              { kind: 'iptables', table: 'nat', chain: 'POSTROUTING', rule: `-s ${CIDR} -o ${IFACE} -j ${RULE}` },
            ],
          },
        ],
      },
      null,
    );
    expect(m.issues.filter((i) => i.code === 'unmappable_rule')).toHaveLength(9);
    expectValueFree(m.issues);
  });

  it('schema refusals: an enum failure, whose own zod message would echo the received value', () => {
    vi.mocked(planFirewallRuleset).mockReturnValueOnce({
      deviceId: 'device-1',
      isVpc: false,
      blocks: [
        {
          id: 'b',
          title: 'b',
          vpcOnly: false,
          rules: [
            { kind: 'port', action: 'allow', port: '22', proto: RULE as never },
            { kind: 'default', direction: 'incoming', policy: 'deny' },
            { kind: 'default', direction: 'routed', policy: 'allow' },
            { kind: 'sysctl', key: 'net.ipv4.ip_forward', value: '1' },
          ],
        },
      ],
    });
    const missing = refusedOf(FLAT_COMPLETE);
    expect(missing.map((m) => [m.code, m.path])).toEqual([['payload_schema_invalid', 'incoming.0.protocol']]);
    expectValueFree(missing);
  });

  describe('schema refusals at one path carry distinct details', () => {
    const planWith = (incoming: FirewallRule[]) =>
      vi.mocked(planFirewallRuleset).mockReturnValueOnce({
        deviceId: 'device-1',
        isVpc: false,
        blocks: [
          {
            id: 'b',
            title: 'b',
            vpcOnly: false,
            rules: [
              ...incoming,
              { kind: 'default', direction: 'incoming', policy: 'deny' },
              { kind: 'default', direction: 'routed', policy: 'allow' },
              { kind: 'sysctl', key: 'net.ipv4.ip_forward', value: '1' },
            ],
          },
        ],
      });
    const port = (action: 'allow' | 'deny'): FirewallRule => ({ kind: 'port', action, port: '22', proto: 'tcp' });

    it('tells an oversized incoming list from one with no accept', () => {
      planWith(Array.from({ length: 513 }, () => port('allow')));
      const oversized = refusedOf(FLAT_COMPLETE);
      planWith([port('deny')]);
      const noAccept = refusedOf(FLAT_COMPLETE);

      expect(oversized.map((m) => [m.path, m.detail])).toEqual([['incoming', 'too_big']]);
      expect(noAccept.map((m) => [m.path, m.detail])).toEqual([['incoming', 'custom']]);
      expectValueFree([...oversized, ...noAccept]);
    });

    it('sets a detail on schema refusals only', () => {
      expect(refusedOf({ ...FLAT_COMPLETE, hubPathInterface: null }).filter((m) => m.detail !== undefined)).toEqual([]);
    });
  });

  it.each([
    ['an interface name with a space and an address', `${IFACE} ${IPV4}`],
    ['an interface name that starts with a dash', `-${IFACE}`],
    ['an interface name longer than the kernel allows', `${IFACE}${IPV6}${CIDR}`],
  ])('schema refusals: %s', (_name, hubPathInterface) => {
    const missing = refusedOf({ ...FLAT_COMPLETE, hubPathInterface });
    expect(missing.every((m) => m.code === 'payload_schema_invalid')).toBe(true);
    expectValueFree(missing);
  });
});

describe('mapFirewallRuleset — every planner rule kind', () => {
  const rulesetOf = (...rules: FirewallRule[]): FirewallRuleset => ({
    deviceId: 'device-1',
    isVpc: false,
    blocks: [{ id: 'b', title: 'b', vpcOnly: false, rules }],
  });
  const mapWithoutOverlay = (ruleset: FirewallRuleset) => mapFirewallRuleset(ruleset, null);
  const refusals = (m: ReturnType<typeof mapFirewallRuleset>) => m.issues.filter((i) => i.code === 'unmappable_rule');

  type Outcome = 'incoming' | 'routed' | 'nat' | 'default' | 'flag' | 'dropped' | 'refused';
  const outcomeOf = (m: ReturnType<typeof mapFirewallRuleset>): Outcome => {
    if (refusals(m).length) return 'refused';
    if (m.incoming.length) return 'incoming';
    if (m.routed.length) return 'routed';
    if (m.nat.length) return 'nat';
    if (m.incomingDefault || m.routedDefault) return 'default';
    if (m.ipv4 !== undefined) return 'flag';
    return 'dropped';
  };

  // one representative rule per kind; the Record type fails to compile when a kind is added without a row
  const KIND_TABLE: Record<FirewallRule['kind'], { rule: FirewallRule; outcome: Outcome }> = {
    named: { rule: { kind: 'named', action: 'allow', name: 'OpenSSH' }, outcome: 'refused' },
    port: { rule: { kind: 'port', action: 'allow', port: '22', proto: 'tcp' }, outcome: 'incoming' },
    from: { rule: { kind: 'from', action: 'deny', src: '10.0.0.0/24' }, outcome: 'incoming' },
    interface: { rule: { kind: 'interface', action: 'allow', direction: 'in', iface: 'wt0' }, outcome: 'incoming' },
    route: { rule: { kind: 'route', action: 'allow', inIface: 'wt0', outIface: 'eth1' }, outcome: 'routed' },
    default: { rule: { kind: 'default', direction: 'incoming', policy: 'deny' }, outcome: 'default' },
    reset: { rule: { kind: 'reset' }, outcome: 'dropped' },
    logging: { rule: { kind: 'logging' }, outcome: 'dropped' },
    enable: { rule: { kind: 'enable' }, outcome: 'dropped' },
    sysctl: { rule: { kind: 'sysctl', key: 'net.ipv4.ip_forward', value: '1' }, outcome: 'flag' },
    iptables: {
      rule: {
        kind: 'iptables',
        table: 'nat',
        chain: 'POSTROUTING',
        rule: '-s 10.1.0.0/16 ! -d 10.1.0.0/16 -o eth0 -j MASQUERADE',
      },
      outcome: 'nat',
    },
    shell: { rule: { kind: 'shell', command: 'ufw allow 80' }, outcome: 'refused' },
    'boot-script': {
      rule: {
        kind: 'boot-script',
        name: 'x',
        rules: [{ kind: 'iptables', chain: 'FORWARD', insertAt: 1, rule: '-s 10.1.0.0/16 -j ACCEPT' }],
      },
      outcome: 'routed',
    },
  };

  it.each(Object.entries(KIND_TABLE))('%s', (kind, { rule, outcome }) => {
    expect(outcomeOf(mapWithoutOverlay(rulesetOf(rule)))).toBe(outcome);
    expect(FIREWALL_RULE_KIND_DISPOSITIONS[kind as FirewallRule['kind']]).toBeTruthy();
  });

  describe('overlay interface', () => {
    const route = (inIface: string, outIface: string, action: 'allow' | 'deny' = 'allow'): FirewallRule => ({
      kind: 'route',
      action,
      inIface,
      outIface,
    });
    const via = (overlay: string | null, ...rules: FirewallRule[]) => mapFirewallRuleset(rulesetOf(...rules), overlay);

    it('maps overlay allows to pass at the head of both lists, keeping plan order', () => {
      const m = via(
        'nb0',
        { kind: 'from', action: 'allow', src: '10.0.0.0/8' },
        { kind: 'interface', action: 'allow', direction: 'in', iface: 'nb0' },
        route('eth0', 'eth1'),
        route('nb0', 'eth1'),
        { kind: 'iptables', chain: 'FORWARD', insertAt: 1, rule: '-s 10.1.0.0/16 -j ACCEPT' },
        route('nb0', 'eth2'),
        route('nb0', 'eth3'),
      );
      expect(m.incoming.map((r) => [r.action, r.in_interface, r.source])).toEqual([
        ['pass', 'nb0', undefined],
        ['accept', undefined, '10.0.0.0/8'],
      ]);
      expect(m.routed.map((r) => [r.action, r.out_interface ?? r.source])).toEqual([
        ['pass', 'eth1'],
        ['pass', 'eth2'],
        ['pass', 'eth3'],
        ['accept', '10.1.0.0/16'],
        ['accept', 'eth1'],
      ]);
    });

    it.each([
      ['no overlay is selected', null],
      ['another interface is the overlay', 'nb1'],
    ])('keeps accept when %s', (_name, overlay) => {
      const m = via(
        overlay,
        { kind: 'interface', action: 'allow', direction: 'in', iface: 'nb0' },
        route('nb0', 'eth1'),
      );
      expect([...m.incoming, ...m.routed].map((r) => r.action)).toEqual(['accept', 'accept']);
    });

    it('requires the overlay argument, so a caller cannot leave it out', () => {
      // @ts-expect-error the overlay is required; null selects none
      expect(() => mapFirewallRuleset(rulesetOf())).not.toThrow();
    });

    it('maps a from allow on the overlay to pass, keeping its source', () => {
      const m = via(
        'nb0',
        { kind: 'from', action: 'allow', src: '192.0.2.0/24' },
        { kind: 'from', action: 'allow', src: '198.51.100.0/24', iface: 'nb0' },
      );
      expect(m.incoming.map((r) => [r.action, r.in_interface, r.source])).toEqual([
        ['pass', 'nb0', '198.51.100.0/24'],
        ['accept', undefined, '192.0.2.0/24'],
      ]);
    });

    it('never passes an out-direction match on the overlay', () => {
      const m = via('nb0', route('eth1', 'nb0'));
      expect(m.routed.map((r) => r.action)).toEqual(['accept']);
    });

    it.each([
      ['an interface deny', { kind: 'interface', action: 'deny', direction: 'in', iface: 'nb0' }],
      ['a from deny', { kind: 'from', action: 'deny', src: '192.0.2.0/24', iface: 'nb0' }],
      ['a route deny', route('nb0', 'eth1', 'deny')],
    ] as [string, FirewallRule][])('refuses %s on the overlay, which the head pass would shadow', (_name, deny) => {
      const m = via('nb0', deny, { kind: 'interface', action: 'allow', direction: 'in', iface: 'nb0' });
      expect(refusals(m).map((i) => i.path)).toEqual(['blocks.b.rules.0']);
      expect([...m.incoming, ...m.routed].map((r) => r.action)).toEqual(['pass']);
    });

    it('keeps a deny on another interface when the overlay has a pass', () => {
      const m = via(
        'nb0',
        { kind: 'from', action: 'deny', src: '192.0.2.0/24', iface: 'eth1' },
        { kind: 'interface', action: 'allow', direction: 'in', iface: 'nb0' },
      );
      expect(refusals(m)).toEqual([]);
      expect(m.incoming.map((r) => r.action)).toEqual(['pass', 'drop']);
    });

    it('does not count a pass as the accept the incoming list must hold', () => {
      const parse = (incoming: unknown[]) =>
        setupCatalog['setup.applyFirewall'].input.safeParse({
          apply: false,
          trial_timeout_s: 120,
          protected_interface: 'eno1',
          incoming,
          incoming_default: 'drop',
          routed: [],
          routed_default: 'pass',
          nat_masquerade: [],
          forwarding: { ipv4: true },
        }).success;
      expect(parse([{ action: 'pass', protocol: 'any', in_interface: 'wt0' }])).toBe(false);
      expect(
        parse([
          { action: 'pass', protocol: 'any', in_interface: 'wt0' },
          { action: 'accept', protocol: 'any', source: '10.0.0.0/8' },
        ]),
      ).toBe(true);
    });
  });

  it('sets no detail on a mapper refusal, so it stays a schema-only field', () => {
    const m = mapWithoutOverlay(rulesetOf({ kind: 'shell', command: 'ufw allow 80' }));
    expect(m.issues.map((i) => i.code)).toEqual([
      'unmappable_rule',
      'default_unset',
      'default_unset',
      'forwarding_unset',
    ]);
    expect(m.issues.filter((i) => i.detail !== undefined)).toEqual([]);
  });

  it('maps allow and deny to accept and drop and refuses reject and limit', () => {
    const m = mapWithoutOverlay(
      rulesetOf(
        { kind: 'from', action: 'allow', src: '10.0.0.0/8' },
        { kind: 'from', action: 'deny', src: '10.0.0.0/8' },
        { kind: 'from', action: 'reject', src: '10.0.0.0/8' },
        { kind: 'port', action: 'limit', port: '22', proto: 'tcp' },
      ),
    );
    expect(m.incoming.map((r) => r.action)).toEqual(['accept', 'drop']);
    expect(refusals(m).map((i) => i.path)).toEqual(['blocks.b.rules.2', 'blocks.b.rules.3']);
  });

  it('expands a port without a protocol to tcp and udp, as ufw matches both', () => {
    const m = mapWithoutOverlay(rulesetOf({ kind: 'port', action: 'allow', port: '53' }));
    expect(m.incoming.map((r) => [r.protocol, r.ports])).toEqual([
      ['tcp', [53]],
      ['udp', [53]],
    ]);
  });

  it('parses port ranges and lists, and refuses other port text', () => {
    const ok = mapWithoutOverlay(rulesetOf({ kind: 'port', action: 'allow', port: '80,8000:8010', proto: 'tcp' }));
    expect(ok.incoming[0]?.ports).toEqual([80, { from: 8000, to: 8010 }]);
    const bad = mapWithoutOverlay(rulesetOf({ kind: 'port', action: 'allow', port: 'http', proto: 'tcp' }));
    expect(refusals(bad)).toHaveLength(1);
  });

  it.each(['8000-8010', '22/tcp', '22abc'])('refuses the port text %j without emitting a rule', (port) => {
    const m = mapWithoutOverlay(rulesetOf({ kind: 'port', action: 'allow', port, proto: 'tcp' }));
    expect(refusals(m)).toHaveLength(1);
    expect(m.incoming).toEqual([]);
  });

  describe('empty ports', () => {
    const portsOf = (...rules: FirewallRule[]) => {
      const m = mapWithoutOverlay(rulesetOf(...rules));
      return { m, ports: [...m.incoming, ...m.routed].map((r) => r.ports) };
    };

    it('omits ports where an empty port means all ports', () => {
      const { m, ports } = portsOf(
        { kind: 'from', action: 'allow', src: '10.0.0.0/8', port: '' },
        { kind: 'interface', action: 'allow', direction: 'in', iface: 'wt0', port: '' },
      );
      expect(refusals(m)).toEqual([]);
      expect(ports).toEqual([undefined, undefined]);
      expect(m.incoming.map((r) => r.protocol)).toEqual(['any', 'any']);
    });

    it.each(['', ' ', ',', '80,', ',80', ' , '])('never emits an empty ports list for the port text %j', (port) => {
      const { m, ports } = portsOf({ kind: 'port', action: 'allow', port, proto: 'tcp' });
      expect(refusals(m)).toHaveLength(1);
      expect(ports).toEqual([]);
    });

    it('refuses a mandatory port left undefined rather than widening it to all ports', () => {
      const { m, ports } = portsOf({ kind: 'port', action: 'allow', port: undefined, proto: 'tcp' });
      expect(refusals(m)).toHaveLength(1);
      expect(ports).toEqual([]);
    });

    it.each([' ', ',', '80,'])('refuses the optional port text %j rather than widening it to all ports', (port) => {
      const { m, ports } = portsOf({ kind: 'from', action: 'allow', src: '10.0.0.0/8', port });
      expect(refusals(m)).toHaveLength(1);
      expect(ports).toEqual([]);
    });
  });

  it('refuses outgoing rules: the agent never changes OUTPUT', () => {
    const m = mapWithoutOverlay(
      rulesetOf(
        { kind: 'interface', action: 'allow', direction: 'out', iface: 'eth0' },
        { kind: 'default', direction: 'outgoing', policy: 'deny' },
      ),
    );
    expect(refusals(m)).toHaveLength(2);
    expect(
      mapWithoutOverlay(rulesetOf({ kind: 'default', direction: 'outgoing', policy: 'allow' })).issues,
    ).not.toContainEqual(expect.objectContaining({ code: 'unmappable_rule' }));
  });

  it('refuses a forwarding sysctl it does not know, and a non 0/1 value', () => {
    const m = mapWithoutOverlay(
      rulesetOf(
        { kind: 'sysctl', key: 'net.ipv4.conf.all.rp_filter', value: '1' },
        { kind: 'sysctl', key: 'net.ipv4.ip_forward', value: '2' },
      ),
    );
    expect(refusals(m)).toHaveLength(2);
  });

  it('reports a plan with no defaults or forwarding instead of guessing them', () => {
    const m = mapWithoutOverlay(rulesetOf());
    expect(m.issues.map((i) => i.code).sort()).toEqual(['default_unset', 'default_unset', 'forwarding_unset']);
  });

  it('drops the IPv6 forwarding sysctl: the payload carries IPv4 forwarding only', () => {
    const v6 = mapWithoutOverlay(rulesetOf({ kind: 'sysctl', key: 'net.ipv6.conf.all.forwarding', value: '1' }));
    expect(outcomeOf(v6)).toBe('dropped');
    expect(v6.issues.map((i) => i.path)).toEqual(['incoming_default', 'routed_default', 'forwarding.ipv4']);
    const v4 = mapWithoutOverlay(
      rulesetOf(
        { kind: 'sysctl', key: 'net.ipv6.conf.all.forwarding', value: '1' },
        { kind: 'sysctl', key: 'net.ipv4.ip_forward', value: '1' },
      ),
    );
    expect(v4.ipv4).toBe(true);
    expect(Object.keys(v4)).not.toContain('ipv6');
  });

  describe('raw iptables text', () => {
    const forwardReturn: FirewallRule = {
      kind: 'iptables',
      chain: 'FORWARD',
      insertAt: 1,
      rule: '-d 10.1.0.0/16 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
    };
    const defaultOf = (direction: 'incoming' | 'routed', policy: 'allow' | 'deny'): FirewallRule => ({
      kind: 'default',
      direction,
      policy,
    });

    it.each([
      ['allow', 'pass'],
      ['deny', 'drop'],
    ] as const)('maps a %s default to %s in both directions, never to a terminal accept', (policy, mapped) => {
      const m = mapWithoutOverlay(rulesetOf(defaultOf('incoming', policy), defaultOf('routed', policy)));
      expect(m.incomingDefault).toBe(mapped);
      expect(m.routedDefault).toBe(mapped);
    });

    it.each(['allow', 'deny'] as const)(
      'skips the conntrack return under a %s default: the agent baseline covers it, and it is not a refusal',
      (policy) => {
        const drop: FirewallRule = { kind: 'route', action: 'deny', inIface: 'a', outIface: 'b' };
        const m = mapWithoutOverlay(rulesetOf(defaultOf('routed', policy), drop, forwardReturn));
        expect(refusals(m)).toEqual([]);
        expect(m.routed).toEqual([expect.objectContaining({ action: 'drop', in_interface: 'a' })]);
      },
    );

    it('skips the conntrack return wherever it is inserted, and keeps the source accept beside it', () => {
      const m = mapWithoutOverlay(
        rulesetOf(
          { ...forwardReturn, insertAt: undefined },
          { kind: 'iptables', chain: 'FORWARD', insertAt: 1, rule: '-s 10.1.0.0/16 -j ACCEPT' },
          { ...forwardReturn, insertAt: 3 },
        ),
      );
      expect(refusals(m)).toEqual([]);
      expect(m.routed).toEqual([{ action: 'accept', protocol: 'any', source: '10.1.0.0/16' }]);
    });

    it.each([
      ['an INPUT rule', { kind: 'iptables', chain: 'INPUT', rule: '-p tcp --dport 22 -j DROP' }],
      ['a FORWARD drop', { kind: 'iptables', chain: 'FORWARD', rule: '-s 10.1.0.0/16 -j DROP' }],
      [
        'a FORWARD rule at another position',
        { kind: 'iptables', chain: 'FORWARD', insertAt: 3, rule: '-s 10.1.0.0/16 -j ACCEPT' },
      ],
      ['an unknown table', { kind: 'iptables', table: 'mangle', chain: 'FORWARD', rule: '-s 10.1.0.0/16 -j ACCEPT' }],
      ['a return for the state NEW', { ...forwardReturn, rule: '-d 10.1.0.0/16 -m conntrack --ctstate NEW -j ACCEPT' }],
      [
        'a return with the verdict DROP',
        { ...forwardReturn, rule: '-d 10.1.0.0/16 -m conntrack --ctstate RELATED,ESTABLISHED -j DROP' },
      ],
      [
        'a return with a leading source match',
        {
          ...forwardReturn,
          rule: '-s 10.2.0.0/16 -d 10.1.0.0/16 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT',
        },
      ],
      ['a destination-only accept', { ...forwardReturn, rule: '-d 10.1.0.0/16 -j ACCEPT' }],
      ['a destination-only drop', { ...forwardReturn, rule: '-d 10.1.0.0/16 -j DROP' }],
      ['the exact return text in INPUT', { ...forwardReturn, chain: 'INPUT' }],
      ['the exact return text in the nat table', { ...forwardReturn, table: 'nat' }],
    ] satisfies [string, FirewallRule][])('refuses %s', (_name, rule) => {
      expect(refusals(mapWithoutOverlay(rulesetOf(rule)))).toHaveLength(1);
    });

    it('carries the masquerade exclusion from the rule, even when it differs from the source', () => {
      const nat = (rule: string): FirewallRule => ({ kind: 'iptables', table: 'nat', chain: 'POSTROUTING', rule });
      const m = mapWithoutOverlay(
        rulesetOf(
          nat('-s 10.1.0.0/16 ! -d 10.1.0.0/16 -o eth0 -j MASQUERADE'),
          nat('-s 10.1.0.0/16 ! -d 10.2.0.0/16 -o eth1 -j MASQUERADE'),
        ),
      );
      expect(refusals(m)).toEqual([]);
      expect(m.nat).toEqual([
        { source: '10.1.0.0/16', out_interface: 'eth0', exclude_destination: '10.1.0.0/16' },
        { source: '10.1.0.0/16', out_interface: 'eth1', exclude_destination: '10.2.0.0/16' },
      ]);
    });

    it.each([
      ['a leading dash', '-eth0'],
      ['more than 15 characters', 'a'.repeat(16)],
      ['a character outside the alphabet', 'eth0;x'],
    ])('refuses a masquerade whose egress has %s', (_name, iface) => {
      const m = mapWithoutOverlay(
        rulesetOf({
          kind: 'iptables',
          table: 'nat',
          chain: 'POSTROUTING',
          rule: `-s 10.1.0.0/16 ! -d 10.1.0.0/16 -o ${iface} -j MASQUERADE`,
        }),
      );
      expect(refusals(m)).toHaveLength(1);
      expect(m.nat).toEqual([]);
    });

    it('accepts a masquerade egress of exactly 15 characters', () => {
      const iface = 'a'.repeat(15);
      const m = mapWithoutOverlay(
        rulesetOf({
          kind: 'iptables',
          table: 'nat',
          chain: 'POSTROUTING',
          rule: `-s 10.1.0.0/16 ! -d 10.1.0.0/16 -o ${iface} -j MASQUERADE`,
        }),
      );
      expect(m.nat.map((n) => n.out_interface)).toEqual([iface]);
    });

    it('refuses a positional POSTROUTING masquerade and emits no NAT entry', () => {
      const m = mapWithoutOverlay(
        rulesetOf({
          kind: 'iptables',
          table: 'nat',
          chain: 'POSTROUTING',
          insertAt: 1,
          rule: '-s 10.1.0.0/16 ! -d 10.1.0.0/16 -o eth0 -j MASQUERADE',
        }),
      );
      expect(refusals(m)).toHaveLength(1);
      expect(m.nat).toEqual([]);
    });

    it('puts head-inserted FORWARD accepts ahead of earlier ones, as iptables does', () => {
      const m = mapWithoutOverlay(
        rulesetOf(
          { kind: 'route', action: 'allow', inIface: 'eth9', outIface: 'eth1' },
          { kind: 'iptables', chain: 'FORWARD', insertAt: 1, rule: '-s 10.1.0.0/16 -j ACCEPT' },
          { kind: 'iptables', chain: 'FORWARD', insertAt: 1, rule: '-s 10.2.0.0/16 -j ACCEPT' },
        ),
      );
      expect(m.routed.map((r) => r.source ?? r.in_interface)).toEqual(['10.2.0.0/16', '10.1.0.0/16', 'eth9']);
    });
  });

  describe('comments', () => {
    it('replaces characters outside the protocol alphabet and trims to 64', () => {
      expect(sanitizeComment("Hydra bridge VPC NAT (reapplied after docker/netbird); it's 'x'")).toBe(
        'Hydra bridge VPC NAT reapplied after docker/netbird it s x',
      );
      expect(sanitizeComment('a'.repeat(100))).toHaveLength(64);
      expect(sanitizeComment('(*)')).toBeUndefined();
      expect(sanitizeComment(undefined)).toBeUndefined();
    });

    it('drops quotes and semicolons from a payload comment', () => {
      const m = mapWithoutOverlay(
        rulesetOf({ kind: 'from', action: 'allow', src: '10.0.0.0/8', comment: "x'; rm -rf /" }),
      );
      expect(m.incoming[0]?.comment).toBe('x rm -rf /');
    });
  });
});
