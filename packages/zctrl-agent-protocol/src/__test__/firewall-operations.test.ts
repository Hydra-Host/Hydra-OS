import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { FIREWALL_BUSY_CODES as ENTRY_BUSY_CODES, FIREWALL_REFUSED_CODES as ENTRY_REFUSED_CODES } from '../index';
import { operations, setupCatalog } from '../operations/index';
import {
  applyFirewall,
  canonicalFirewallRulesetJson,
  FIREWALL_BUSY_CODES,
  FIREWALL_REFUSED_CODES,
  FIREWALL_STEP_NAMES,
  FirewallAction,
  FirewallDefaultAction,
  FirewallRule,
} from '../operations/setup';

const rulesetDigest = (input: Parameters<typeof canonicalFirewallRulesetJson>[0]) =>
  createHash('sha256').update(canonicalFirewallRulesetJson(input), 'utf8').digest('hex');

const accept = (extra: Record<string, unknown> = {}) => ({ action: 'accept', protocol: 'tcp', ports: [22], ...extra });

function plan(overrides: Record<string, unknown> = {}) {
  return {
    protected_interface: 'eth0',
    incoming: [accept()],
    incoming_default: 'drop',
    routed: [],
    routed_default: 'drop',
    nat_masquerade: [],
    forwarding: { ipv4: false },
    ...overrides,
  };
}

function issueMessages(input: unknown): string[] {
  const result = applyFirewall.input.safeParse(input);
  return result.success ? [] : result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
}

describe('setup.applyFirewall registration', () => {
  it('appears as setup.applyFirewall in the setup catalog and the full operation map', () => {
    expect(setupCatalog['setup.applyFirewall']).toBe(applyFirewall);
    expect(operations['setup.applyFirewall']).toBe(applyFirewall);
  });
});

describe('setup.applyFirewall input: valid plans', () => {
  it('parses a flat-host plan and fills the defaults', () => {
    const parsed = applyFirewall.input.parse(
      plan({
        incoming: [
          accept({ ports: [22, { from: 8000, to: 8100 }], source: '10.0.0.0/8', comment: 'ssh from lan' }),
          { action: 'accept', protocol: 'icmp' },
          { action: 'accept', protocol: 'any', in_interface: 'lo' },
        ],
      }),
    );
    expect(parsed.apply).toBe(false);
    expect(parsed.trial_timeout_s).toBe(120);
    expect(parsed.incoming).toHaveLength(3);
    expect(parsed.incoming[1]?.protocol).toBe('icmp');
  });

  it('defaults a rule protocol to any', () => {
    expect(FirewallRule.parse({ action: 'drop' }).protocol).toBe('any');
  });

  it('parses a VPC-like plan with routed rules, NAT and forwarding', () => {
    const parsed = applyFirewall.input.parse(
      plan({
        apply: true,
        trial_timeout_s: 300,
        incoming: [accept({ ports: [22] }), accept({ protocol: 'udp', ports: [51820], in_interface: 'eth0' })],
        routed: [
          {
            action: 'accept',
            protocol: 'tcp',
            ports: [443],
            source: '10.20.0.0/16',
            destination: '10.30.0.0/24',
            in_interface: 'br-vpc',
            out_interface: 'br-vpc',
          },
          { action: 'accept', source: '2001:db8::/32', destination: '2001:db8:1::/48' },
        ],
        routed_default: 'drop',
        nat_masquerade: [{ source: '10.20.0.0/16', out_interface: 'eth0' }],
        forwarding: { ipv4: true },
      }),
    );
    expect(parsed.routed).toHaveLength(2);
    expect(parsed.nat_masquerade[0]?.out_interface).toBe('eth0');
  });

  it('accepts a source-only IPv6 CIDR and a rule with ports omitted on any protocol', () => {
    expect(
      issueMessages(plan({ incoming: [accept({ source: '2001:db8::/32' }), { action: 'accept', protocol: 'any' }] })),
    ).toEqual([]);
  });

  it('rejects an empty ports list on every protocol, because it would read as all ports', () => {
    for (const protocol of ['tcp', 'udp', 'icmp', 'any']) {
      const messages = issueMessages(plan({ incoming: [accept(), { action: 'accept', protocol, ports: [] }] }));
      expect(messages.length, protocol).toBeGreaterThan(0);
    }
  });

  it('accepts the documented numeric limits', () => {
    expect(issueMessages(plan({ trial_timeout_s: 30 }))).toEqual([]);
    expect(issueMessages(plan({ trial_timeout_s: 600 }))).toEqual([]);
    expect(issueMessages(plan({ incoming: [accept({ ports: [1, 65535, { from: 1, to: 65535 }] })] }))).toEqual([]);
  });
});

describe('setup.applyFirewall input: refinements', () => {
  it('rejects ports on any and icmp rules', () => {
    for (const protocol of ['any', 'icmp']) {
      const messages = issueMessages(plan({ incoming: [accept(), { action: 'accept', protocol, ports: [80] }] }));
      expect(messages.join('\n')).toContain('ports are only allowed when protocol is tcp or udp');
    }
  });

  it('rejects a rule that mixes IPv4 and IPv6 source and destination', () => {
    const messages = issueMessages(
      plan({ routed: [{ action: 'accept', source: '10.0.0.0/8', destination: '2001:db8::/32' }] }),
    );
    expect(messages.join('\n')).toContain('same IP family');
  });

  it('rejects out_interface in an incoming rule but allows it in a routed rule', () => {
    const messages = issueMessages(plan({ incoming: [accept(), accept({ out_interface: 'eth1' })] }));
    expect(messages).toContain('incoming.1.out_interface: out_interface is not allowed in incoming rules');
    expect(issueMessages(plan({ routed: [{ action: 'accept', out_interface: 'eth1' }] }))).toEqual([]);
  });

  it('rejects an empty incoming list', () => {
    expect(issueMessages(plan({ incoming: [] })).join('\n')).toContain('at least one accept rule');
  });

  it('rejects an all-drop incoming list', () => {
    const messages = issueMessages(plan({ incoming: [{ action: 'drop' }, { action: 'drop', protocol: 'tcp' }] }));
    expect(messages.join('\n')).toContain('at least one accept rule');
  });

  it('accepts an incoming list whose only accept rule comes last', () => {
    expect(issueMessages(plan({ incoming: [{ action: 'drop', source: '192.0.2.0/24' }, accept()] }))).toEqual([]);
  });

  it('does not require an accept rule in the routed list', () => {
    expect(issueMessages(plan({ routed: [{ action: 'drop' }] }))).toEqual([]);
    expect(issueMessages(plan({ routed: [] }))).toEqual([]);
  });

  it('rejects a port range whose from is above to', () => {
    const messages = issueMessages(plan({ incoming: [accept({ ports: [{ from: 200, to: 100 }] })] }));
    expect(messages.join('\n')).toContain('"from" must not exceed "to"');
  });
});

describe('setup.applyFirewall input: sizes and bounds', () => {
  it('caps each rule list at 512', () => {
    const rules = (n: number) => Array.from({ length: n }, () => accept());
    expect(issueMessages(plan({ incoming: rules(512) }))).toEqual([]);
    expect(issueMessages(plan({ incoming: rules(513) })).length).toBeGreaterThan(0);
    expect(issueMessages(plan({ routed: rules(512) }))).toEqual([]);
    expect(issueMessages(plan({ routed: rules(513) })).length).toBeGreaterThan(0);
  });

  it('caps ports per rule at 16', () => {
    const ports = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
    expect(issueMessages(plan({ incoming: [accept({ ports: ports(16) })] }))).toEqual([]);
    expect(issueMessages(plan({ incoming: [accept({ ports: ports(17) })] })).length).toBeGreaterThan(0);
  });

  it('caps NAT entries at 16', () => {
    const nat = (n: number) => Array.from({ length: n }, () => ({ source: '10.0.0.0/8', out_interface: 'eth0' }));
    expect(issueMessages(plan({ nat_masquerade: nat(16) }))).toEqual([]);
    expect(issueMessages(plan({ nat_masquerade: nat(17) })).length).toBeGreaterThan(0);
  });

  it('bounds the trial timeout to 30..600 seconds', () => {
    for (const value of [29, 601, 1.5]) {
      expect(issueMessages(plan({ trial_timeout_s: value })).length).toBeGreaterThan(0);
    }
  });

  it('bounds ports to 1..65535 integers', () => {
    for (const port of [0, 65536, -1, 1.5, '22']) {
      expect(issueMessages(plan({ incoming: [accept({ ports: [port] })] })).length).toBeGreaterThan(0);
    }
    expect(issueMessages(plan({ incoming: [accept({ ports: [{ from: 0, to: 10 }] })] })).length).toBeGreaterThan(0);
  });
});

describe('setup.applyFirewall input: no free text', () => {
  it('rejects unknown keys at every level', () => {
    expect(issueMessages({ ...plan(), extra: true }).length).toBeGreaterThan(0);
    expect(issueMessages(plan({ incoming: [accept({ raw: '-j ACCEPT' })] })).length).toBeGreaterThan(0);
    expect(issueMessages(plan({ forwarding: { ipv4: true, extra: 1 } })).length).toBeGreaterThan(0);
    expect(
      issueMessages(plan({ nat_masquerade: [{ source: '10.0.0.0/8', out_interface: 'eth0', to: '1.2.3.4' }] })).length,
    ).toBeGreaterThan(0);
    expect(
      issueMessages(plan({ incoming: [accept({ ports: [{ from: 1, to: 2, step: 1 }] })] })).length,
    ).toBeGreaterThan(0);
  });

  it('rejects CIDRs that are not strict addresses with a prefix length', () => {
    const bad = [
      '10.0.0.1',
      '10.0.0.0/33',
      '10.0.0.0/-1',
      '10.0.0.0/08x',
      '10.0.0.0/8\n',
      ' 10.0.0.0/8',
      '10.0.0/8',
      '010.0.0.0/8',
      '256.0.0.0/8',
      '2001:db8::/129',
      '2001:db8::',
      'fe80::1%eth0/64',
      '2001:db8:::1/64',
      '10.0.0.0/8; iptables -F',
      'example.com/24',
      '10.0.0.0/8 -j ACCEPT',
      '',
    ];
    for (const value of bad) {
      expect(
        issueMessages(plan({ incoming: [accept({ source: value })] })).length,
        `source ${JSON.stringify(value)}`,
      ).toBeGreaterThan(0);
      expect(
        issueMessages(plan({ routed: [{ action: 'accept', destination: value }] })).length,
        `destination ${JSON.stringify(value)}`,
      ).toBeGreaterThan(0);
    }
  });

  it('rejects a prefix length with a leading zero, which iptables may read as octal', () => {
    for (const value of ['192.0.2.0/08', '192.0.2.0/010', '192.0.2.0/024', '203.0.113.7/032', '2001:db8::/064']) {
      expect(issueMessages(plan({ incoming: [accept({ source: value })] })).length, value).toBeGreaterThan(0);
    }
  });

  it('accepts a host CIDR, canonical prefixes and zero-length prefixes in both families', () => {
    for (const value of ['10.0.0.5/32', '10.0.0.0/8', '0.0.0.0/0', '::/0', '2001:db8::/64', '2001:db8::1/128']) {
      expect(issueMessages(plan({ incoming: [accept({ source: value })] })), value).toEqual([]);
    }
  });

  it('rejects interface names that are not Linux interface names', () => {
    const bad = ['', 'eth0 ', 'eth 0', 'eth0;ls', 'a/b', 'eth0:1', 'averyveryverylongname', '-j', '-eth0', 'eth0\n'];
    for (const value of bad) {
      expect(
        issueMessages(plan({ protected_interface: value })).length,
        `protected ${JSON.stringify(value)}`,
      ).toBeGreaterThan(0);
      expect(
        issueMessages(plan({ incoming: [accept({ in_interface: value })] })).length,
        `in ${JSON.stringify(value)}`,
      ).toBeGreaterThan(0);
      expect(
        issueMessages(plan({ routed: [{ action: 'accept', out_interface: value }] })).length,
        `out ${JSON.stringify(value)}`,
      ).toBeGreaterThan(0);
      expect(
        issueMessages(plan({ nat_masquerade: [{ source: '10.0.0.0/8', out_interface: value }] })).length,
        `nat ${JSON.stringify(value)}`,
      ).toBeGreaterThan(0);
    }
  });

  it('requires an IPv4 CIDR for NAT masquerade', () => {
    const messages = issueMessages(plan({ nat_masquerade: [{ source: '2001:db8::/32', out_interface: 'eth0' }] }));
    expect(messages.join('\n')).toContain('IPv4 CIDR');
  });

  it('takes an optional IPv4 destination exclusion on a NAT entry and rejects anything else there', () => {
    const nat = (extra: Record<string, unknown>) => ({
      nat_masquerade: [{ source: '10.20.0.0/16', out_interface: 'eth0', ...extra }],
    });
    expect(issueMessages(plan(nat({ exclude_destination: '10.20.0.0/16' })))).toEqual([]);
    expect(issueMessages(plan(nat({})))).toEqual([]);
    for (const value of ['2001:db8::/32', '10.20.0.0', '10.20.0.0/016', '10.20.0.0/8; ls', '']) {
      expect(issueMessages(plan(nat({ exclude_destination: value }))).length, value).toBeGreaterThan(0);
    }
  });

  it('limits the comment to 64 characters from a safe alphabet', () => {
    expect(issueMessages(plan({ incoming: [accept({ comment: 'a'.repeat(64) })] }))).toEqual([]);
    expect(issueMessages(plan({ incoming: [accept({ comment: 'ssh: mgmt/lan_1.0-a' })] }))).toEqual([]);
    for (const comment of ['a'.repeat(65), 'quote"', "it's", 'a;b', '$(id)', 'a\nb', 'a`b`', 'a|b', 'a&b', 'ünï']) {
      expect(issueMessages(plan({ incoming: [accept({ comment })] })).length, JSON.stringify(comment)).toBeGreaterThan(
        0,
      );
    }
  });

  it('takes pass or drop as a list default and refuses a default accept', () => {
    expect(issueMessages(plan({ incoming_default: 'pass', routed_default: 'pass' }))).toEqual([]);
    expect(issueMessages(plan({ incoming_default: 'drop', routed_default: 'drop' }))).toEqual([]);
    expect(issueMessages(plan({ incoming_default: 'accept' })).length).toBeGreaterThan(0);
    expect(issueMessages(plan({ routed_default: 'accept' })).length).toBeGreaterThan(0);
  });

  it('takes accept, drop and pass as a rule action, in both lists', () => {
    for (const action of ['accept', 'drop', 'pass']) {
      expect(issueMessages(plan({ incoming: [accept(), { action, source: '192.0.2.0/24' }] })), action).toEqual([]);
      expect(issueMessages(plan({ routed: [{ action, in_interface: 'wt0' }] })), action).toEqual([]);
    }
    expect(FirewallAction.options).toEqual(['accept', 'drop', 'pass']);
  });

  it('keeps the list default at pass | drop and refuses accept there', () => {
    expect(FirewallDefaultAction.options).toEqual(['pass', 'drop']);
    expect(issueMessages(plan({ incoming_default: 'accept' })).length).toBeGreaterThan(0);
  });

  it('does not count a pass rule as an incoming allow', () => {
    const passOnly = plan({ incoming: [{ action: 'pass', in_interface: 'wt0' }, { action: 'drop' }] });
    expect(issueMessages(passOnly).join('\n')).toContain('at least one accept rule');
    expect(issueMessages(plan({ incoming: [{ action: 'pass', in_interface: 'wt0' }] })).join('\n')).toContain(
      'at least one accept rule',
    );
    expect(issueMessages(plan({ incoming: [{ action: 'pass', in_interface: 'wt0' }, accept()] }))).toEqual([]);
  });

  it('has no IPv6 forwarding flag', () => {
    expect(issueMessages(plan({ forwarding: { ipv4: true, ipv6: true } })).length).toBeGreaterThan(0);
    expect(issueMessages(plan({ forwarding: { ipv4: true, ipv6: false } })).length).toBeGreaterThan(0);
    expect(issueMessages(plan({ forwarding: {} })).length).toBeGreaterThan(0);
  });

  it('rejects unknown actions, protocols and defaults', () => {
    expect(issueMessages(plan({ incoming_default: 'reject' })).length).toBeGreaterThan(0);
    expect(issueMessages(plan({ routed_default: 'allow' })).length).toBeGreaterThan(0);
    expect(issueMessages(plan({ incoming: [accept({ protocol: 'sctp', ports: undefined })] })).length).toBeGreaterThan(
      0,
    );
    expect(issueMessages(plan({ incoming: [{ action: 'log' }] })).length).toBeGreaterThan(0);
  });

  it('requires the plan-level fields', () => {
    for (const key of [
      'protected_interface',
      'incoming',
      'incoming_default',
      'routed',
      'routed_default',
      'nat_masquerade',
      'forwarding',
    ]) {
      const rest: Record<string, unknown> = plan();
      delete rest[key];
      expect(applyFirewall.input.safeParse(rest).success, key).toBe(false);
    }
  });
});

describe('setup.applyFirewall output', () => {
  it('parses a confirmed apply report', () => {
    const parsed = applyFirewall.output.parse({
      applied: true,
      rule_counts: { incoming: 3, routed: 2, nat: 1 },
      steps: [
        { step: 'validate', status: 'ok' },
        { step: 'snapshot', status: 'ok' },
        { step: 'apply', status: 'ok' },
        { step: 'trial', status: 'confirmed', detail: 'hub reached after 7s' },
        { step: 'persist', status: 'ok' },
      ],
    });
    expect(parsed.steps).toHaveLength(5);
  });

  it('parses a reverted trial and a dry run', () => {
    expect(
      applyFirewall.output.safeParse({
        applied: false,
        rule_counts: { incoming: 1, routed: 0, nat: 0 },
        steps: [
          { step: 'apply', status: 'ok' },
          { step: 'trial', status: 'reverted', detail: 'hub unreachable for 120s' },
          { step: 'persist', status: 'skipped' },
        ],
      }).success,
    ).toBe(true);
    expect(
      applyFirewall.output.safeParse({
        applied: false,
        rule_counts: { incoming: 1, routed: 0, nat: 0 },
        steps: [{ step: 'validate', status: 'ok' }],
      }).success,
    ).toBe(true);
  });

  it('rejects unknown step names, statuses and negative counts', () => {
    const base = { applied: true, rule_counts: { incoming: 1, routed: 0, nat: 0 }, steps: [] };
    expect(applyFirewall.output.safeParse({ ...base, steps: [{ step: 'flush', status: 'ok' }] }).success).toBe(false);
    expect(applyFirewall.output.safeParse({ ...base, steps: [{ step: 'apply', status: 'changed' }] }).success).toBe(
      false,
    );
    expect(applyFirewall.output.safeParse({ ...base, rule_counts: { incoming: -1, routed: 0, nat: 0 } }).success).toBe(
      false,
    );
  });
});

describe('canonicalFirewallRulesetJson', () => {
  const canonical = (input: Record<string, unknown>) => canonicalFirewallRulesetJson(applyFirewall.input.parse(input));

  it('is the same for key order and for apply and trial_timeout_s, which are not part of the ruleset', () => {
    const a = canonical(plan({ apply: true, trial_timeout_s: 30 }));
    const { forwarding, ...rest } = plan();
    const reordered = { forwarding, ...rest, apply: false, trial_timeout_s: 600 };
    expect(canonical(reordered)).toBe(a);
    expect(a).not.toContain('trial_timeout_s');
  });

  it('changes with any ruleset field, including the order of rules', () => {
    const base = canonical(plan({ incoming: [accept(), accept({ ports: [80] })] }));
    expect(canonical(plan({ incoming: [accept({ ports: [80] }), accept()] }))).not.toBe(base);
    expect(canonical(plan({ incoming: [accept(), accept({ ports: [80] })], incoming_default: 'pass' }))).not.toBe(base);
    expect(canonical(plan({ incoming: [accept(), accept({ ports: [81] })] }))).not.toBe(base);
  });

  it('carries a pass action as its own value, so a pass rule and an accept rule digest differently', () => {
    const withAction = (action: string) => plan({ incoming: [accept(), { action, in_interface: 'wt0' }] });
    expect(canonical(withAction('pass'))).toContain('{"action":"pass","in_interface":"wt0","protocol":"any"}');
    expect(rulesetDigest(applyFirewall.input.parse(withAction('pass')))).not.toBe(
      rulesetDigest(applyFirewall.input.parse(withAction('accept'))),
    );
  });
});

describe('setup.applyFirewall ruleset digest golden vectors', () => {
  const parse = (input: unknown) => applyFirewall.input.parse(input);
  const MINIMAL = {
    canonical:
      '{"forwarding":{"ipv4":false},"incoming":[{"action":"accept","ports":[22],"protocol":"tcp"}],"incoming_default":"drop","nat_masquerade":[],"protected_interface":"eth0","routed":[],"routed_default":"drop"}',
    digest: '71bb2f038472cb34817c494fec79b2aa7e0544432e9e4bb9f91881d5fc5bd888',
  };
  const FULL = {
    input: {
      apply: true,
      trial_timeout_s: 90,
      protected_interface: 'eth0',
      incoming: [
        {
          action: 'accept',
          protocol: 'tcp',
          ports: [22, { from: 8000, to: 8100 }],
          source: '192.0.2.0/24',
          comment: 'ssh',
        },
        { action: 'accept', protocol: 'icmp' },
        { action: 'drop', source: '2001:db8::/32' },
      ],
      incoming_default: 'pass',
      routed: [
        {
          action: 'accept',
          protocol: 'udp',
          ports: [53],
          destination: '10.30.0.0/24',
          in_interface: 'br0',
          out_interface: 'eth0',
        },
      ],
      routed_default: 'drop',
      nat_masquerade: [{ source: '10.20.0.0/16', out_interface: 'eth0', exclude_destination: '10.30.0.0/24' }],
      forwarding: { ipv4: true },
    },
    canonical:
      '{"forwarding":{"ipv4":true},"incoming":[{"action":"accept","comment":"ssh","ports":[22,{"from":8000,"to":8100}],"protocol":"tcp","source":"192.0.2.0/24"},{"action":"accept","protocol":"icmp"},{"action":"drop","protocol":"any","source":"2001:db8::/32"}],"incoming_default":"pass","nat_masquerade":[{"exclude_destination":"10.30.0.0/24","out_interface":"eth0","source":"10.20.0.0/16"}],"protected_interface":"eth0","routed":[{"action":"accept","destination":"10.30.0.0/24","in_interface":"br0","out_interface":"eth0","ports":[53],"protocol":"udp"}],"routed_default":"drop"}',
    digest: '5bb170f3f605c908eb76006a1054b67284c05a4ac7f30c92adab3635d04ba974',
  };

  it('pins the canonical bytes and the sha256 hex of a minimal ruleset', () => {
    const input = parse(plan());
    expect(canonicalFirewallRulesetJson(input)).toBe(MINIMAL.canonical);
    expect(rulesetDigest(input)).toBe(MINIMAL.digest);
  });

  it('pins them for a ruleset with ranges, IPv6, a default, a nat exclusion and a comment', () => {
    const input = parse(FULL.input);
    expect(canonicalFirewallRulesetJson(input)).toBe(FULL.canonical);
    expect(rulesetDigest(input)).toBe(FULL.digest);
  });

  it('is 64 lowercase hex characters of sha256 over the UTF-8 canonical text', () => {
    expect(rulesetDigest(parse(plan()))).toMatch(/^[0-9a-f]{64}$/);
    expect(createHash('sha256').update(MINIMAL.canonical, 'utf8').digest('hex')).toBe(MINIMAL.digest);
  });

  it('ignores apply, trial_timeout_s, allow_ssh_lockout, failure_detail_level and key order, and keeps list order significant', () => {
    expect(rulesetDigest(parse(plan({ apply: true, trial_timeout_s: 600 })))).toBe(MINIMAL.digest);
    expect(rulesetDigest(parse(plan({ allow_ssh_lockout: true })))).toBe(MINIMAL.digest);
    expect(rulesetDigest(parse(plan({ failure_detail_level: 'journal' })))).toBe(MINIMAL.digest);
    const { forwarding, ...rest } = plan();
    const reordered = { forwarding, ...rest };
    expect(rulesetDigest(parse(reordered))).toBe(MINIMAL.digest);
    const swapped = { ...FULL.input, incoming: [...FULL.input.incoming].reverse() };
    expect(rulesetDigest(parse(swapped))).not.toBe(FULL.digest);
  });

  it('omits an absent optional field from the bytes, so an explicit undefined hashes the same', () => {
    const withUndefined = parse(plan({ incoming: [accept({ source: undefined, comment: undefined })] }));
    expect(rulesetDigest(withUndefined)).toBe(MINIMAL.digest);
  });

  it('digests every input field except the four control fields, so a new field is a conscious choice', () => {
    const controlFields = ['apply', 'trial_timeout_s', 'allow_ssh_lockout', 'failure_detail_level'];
    const rulesetFields = [
      'forwarding',
      'incoming',
      'incoming_default',
      'nat_masquerade',
      'protected_interface',
      'routed',
      'routed_default',
    ];
    const schemaFields = Object.keys(applyFirewall.input.innerType().shape).sort();
    expect(schemaFields).toEqual([...controlFields, ...rulesetFields].sort());
    const digested = Object.keys(JSON.parse(canonicalFirewallRulesetJson(parse(FULL.input))) as object).sort();
    expect(digested).toEqual(rulesetFields);
  });
});

describe('setup.applyFirewall ssh_access check contract', () => {
  it('defaults allow_ssh_lockout to false and accepts only a boolean', () => {
    expect(applyFirewall.input.parse(plan()).allow_ssh_lockout).toBe(false);
    expect(applyFirewall.input.parse(plan({ allow_ssh_lockout: true })).allow_ssh_lockout).toBe(true);
    expect(issueMessages(plan({ allow_ssh_lockout: 'yes' }))).not.toEqual([]);
  });

  it('names ssh_access in the closed step set, right after validate, and the output accepts it', () => {
    expect([...FIREWALL_STEP_NAMES]).toEqual(['validate', 'ssh_access', 'snapshot', 'apply', 'trial', 'persist']);
    const output = applyFirewall.output.parse({
      applied: false,
      rule_counts: { incoming: 1, routed: 0, nat: 0 },
      steps: [
        { step: 'validate', status: 'ok' },
        { step: 'ssh_access', status: 'skipped', detail: 'no SSH session to check' },
      ],
    });
    expect(output.steps[1]?.step).toBe('ssh_access');
    expect(
      applyFirewall.output.safeParse({
        applied: false,
        rule_counts: { incoming: 0, routed: 0, nat: 0 },
        steps: [{ step: 'ssh_lockout', status: 'ok' }],
      }).success,
    ).toBe(false);
  });
});

describe('setup.applyFirewall refusal codes', () => {
  it('lists the codes that refuse a request and change nothing, and is exported from the package entry', () => {
    expect([...FIREWALL_REFUSED_CODES]).toEqual(['FIREWALL_TOOL_MISSING', 'FIREWALL_SSH_LOCKOUT']);
    expect(ENTRY_REFUSED_CODES).toBe(FIREWALL_REFUSED_CODES);
  });

  it('exports the transient busy code apart from the refusals, and from the package entry', () => {
    expect([...FIREWALL_BUSY_CODES]).toEqual(['FIREWALL_TRIAL_BUSY']);
    expect(ENTRY_BUSY_CODES).toBe(FIREWALL_BUSY_CODES);
    for (const code of FIREWALL_BUSY_CODES) expect(FIREWALL_REFUSED_CODES as readonly string[]).not.toContain(code);
  });

  it('documents the generic codes as raised by the dispatcher or the input parsing, and leaves them unlisted', () => {
    const source = readFileSync(resolve(__dirname, '../operations/setup.ts'), 'utf8');
    expect(source).toMatch(
      /INVALID_INPUT and UNKNOWN_OPERATION are generic codes \(raised by the dispatcher or the input parsing\) and are not listed/,
    );
  });

  it('leaves out the generic codes, the unresolved trial and the codes that mean the host state is unknown', () => {
    for (const code of [
      'INVALID_INPUT',
      'UNKNOWN_OPERATION',
      'FIREWALL_TRIAL_UNRESOLVED',
      'FIREWALL_TRIAL_RESTORE_FAILED',
      'OPERATION_FAILED',
    ]) {
      expect(FIREWALL_REFUSED_CODES as readonly string[]).not.toContain(code);
      expect(FIREWALL_BUSY_CODES as readonly string[]).not.toContain(code);
    }
  });

  const root = resolve(__dirname, '../../../..');
  const flatten = (text: string) => text.replace(/\n\/\/ ?|\s+/g, ' ');
  const texts: Array<[string, string]> = [
    ['the Zod description', applyFirewall.input.description ?? ''],
    ['setup.proto', flatten(readFileSync(resolve(root, 'proto/brokkr/agent/v1/operations/setup.proto'), 'utf8'))],
    ['the proto changelog', flatten(readFileSync(resolve(root, 'proto/CHANGELOG.md'), 'utf8'))],
  ];

  it.each(texts)('%s names every refusal code, INVALID_INPUT included, as changing nothing', (_name, text) => {
    const sentence =
      /`?INVALID_INPUT`?, `?FIREWALL_TOOL_MISSING`? and `?FIREWALL_SSH_LOCKOUT`? refuse the request and change nothing\./;
    expect(text).toMatch(sentence);
    for (const code of FIREWALL_REFUSED_CODES) expect(text).toContain(code);
  });

  it.each(texts)('%s says the unresolved trial changes nothing but leaves the host state unknown', (_name, text) => {
    expect(text).toMatch(
      /`?FIREWALL_TRIAL_UNRESOLVED`? changes nothing, but reports that the restore of an earlier trial never finished: the host state is unknown or partial until the agent recovers it/,
    );
    expect(text).not.toMatch(/`?FIREWALL_TRIAL_UNRESOLVED`?[^.]*refuse the request/);
    expect(text).toMatch(/`?FIREWALL_TRIAL_RESTORE_FAILED`? means the host state is unknown or partial/);
  });
});

describe('setup.applyFirewall public contract text', () => {
  const root = resolve(__dirname, '../../../..');
  const proto = readFileSync(resolve(root, 'proto/brokkr/agent/v1/operations/setup.proto'), 'utf8');
  const changelog = readFileSync(resolve(root, 'proto/CHANGELOG.md'), 'utf8')
    .split('\n## ')
    .find((section) => /^[^\n]*firewall ruleset delivery/.test(section))!;
  const zod = applyFirewall.input.description ?? '';
  const flat = (text: string) => text.replace(/\n\/\/ ?|\n {2}|\s+/g, ' ');

  it.each([
    ['the Zod description', zod],
    ['setup.proto', flat(proto)],
    ['the proto changelog', flat(changelog)],
  ])('%s states the baseline, jump placement, pass as RETURN, rollout rule and IPv4-only forwarding', (_name, text) => {
    expect(text).toMatch(
      /loopback, ESTABLISHED\/RELATED, ICMP and ICMPv6 echo requests from any source, DHCP replies \(UDP 67 to 68, IPv4 only\)/,
    );
    expect(text).toMatch(/IPv6 neighbour and router discovery and DHCPv6 replies/);
    expect(text).toMatch(/`?BOSS-FORWARD`? (starts with a fixed|accepts) ESTABLISHED\/RELATED/);
    expect(text).toMatch(
      /rule 1 of `?INPUT`?, `?FORWARD`? and `?POSTROUTING`?, ahead of Docker and other iptables rules in the same chains/,
    );
    expect(text).toMatch(/pass`? returns to the built-in chain/);
    expect(text).toMatch(
      /matching `?pass`? is not: it renders as `?RETURN`? and hands the packet back to the built-in chain/,
    );
    expect(text).toMatch(/put it before the rules it must take precedence over/);
    expect(text).toMatch(/built-in chain's own rules and policy decide last/);
    expect(text).toMatch(/[Aa] new input field or enum value needs the agents updated first/);
    expect(text).toMatch(/do not decide every packet/);
    expect(text).toMatch(/probed, not exempted/);
    expect(text).toMatch(/FIREWALL_TRIAL_RESTORE_FAILED/);
  });

  it.each([
    ['the Zod description', zod],
    ['setup.proto', flat(proto)],
    ['the proto changelog', flat(changelog)],
  ])(
    '%s says BUSY is transient, other codes mean unknown state, and the timeout must outlast the trial',
    (_n, text) => {
      expect(text).toMatch(/`?FIREWALL_TRIAL_BUSY`? is transient: retry after a short delay/);
      expect(text).toMatch(/including `?OPERATION_FAILED`? and `?TIMEOUT`?, means the firewall state is unknown/);
      expect(text).toMatch(/dispatch timeout must exceed `?trial_timeout_s`? plus a margin/);
      expect(text).toMatch(/ICMPv6/i);
      expect(text).toMatch(/every 60 seconds, only while a ruleset is applied/);
      expect(text).not.toMatch(/ahead of Docker, NetBird/);
      expect(text).not.toMatch(/\bRefusals\b/);
    },
  );

  it.each([
    ['the Zod description', zod],
    ['setup.proto', flat(proto)],
    ['the proto changelog', flat(changelog)],
  ])('%s describes the ssh_access step, FIREWALL_SSH_LOCKOUT and the allow_ssh_lockout override', (_name, text) => {
    expect(text).toMatch(/`?ssh_access`? step/);
    expect(text).toMatch(/NEW TCP connection from each session peer/);
    expect(text).toMatch(/`?FIREWALL_SSH_LOCKOUT`?/);
    expect(text).toMatch(/refused before the snapshot and before any write/);
    expect(text).toMatch(/unless `?allow_ssh_lockout`? is true/);
    expect(text).toMatch(
      /boot re-apply of the confirmed ruleset and the periodic drift pass do not run (this|the) check/,
    );
    expect(text).toMatch(/by its 1-based position in `?incoming`?, source, port and action only/);
    expect(text).toMatch(/an `?ok`? detail names no peer, only a count per matched rule/);
    expect(text).toMatch(/the `?ssh_access`? step stays `?failed`? inside a successful result/);
    expect(text).toMatch(/its detail says the override was used/);
    expect(text).toMatch(/A dry run \(`?apply`? false\) reports a failed `?ssh_access`? step in its normal output/);
    expect(text).toMatch(/never returns `?FIREWALL_SSH_LOCKOUT`?: it predicts the refusal/);
    expect(text).toMatch(/kernel routes the reply to that peer through \(an approximation of the arrival interface\)/);
    expect(text).not.toMatch(/interface that holds the local address/);
    expect(text).toMatch(/no longer holds, and that the kernel does not own either, is ignored and counted/);
    expect(text).toMatch(/stale SSH sessions ignored/);
    expect(text).toMatch(/A session of a port sshd no longer listens on is not ignored/);
    expect(text).toMatch(
      /a port that a process other than sshd holds, when a session exists and sshd listens on no port, or when a socket owner that mentions sshd cannot be read/,
    );
    expect(text).toMatch(/\(established TCP connections that a root-owned sshd process holds\)/);
    expect(text).not.toMatch(/\(established TCP connections that sshd holds\)/);
    expect(text).toMatch(
      /ignored as unauthenticated only when every process that owns it is a pre-login sshd process and at least one of them is the network child, `?sshd-auth`?, or a just-accepted or re-exec process: the owner is `?sshd-auth`?, or its process title ends in `?\[net\]`?, `?\[accepted\]`? or `?\[rexeced\]`?/,
    );
    expect(text).toMatch(
      /A privileged monitor \(a title ending in `?\[priv\]`?\) counts as pre-login only beside such a process/,
    );
    expect(text).toMatch(
      /a lone privileged monitor, or a connection that only privileged monitors hold, is a live session/,
    );
    expect(text).not.toMatch(/positively pre-auth/);
    expect(text).toMatch(
      /counted in the detail \(for example `?2 unauthenticated connections ignored`?\) and never named/,
    );
    expect(text).toMatch(/a title that cannot be read is a live session/);
    expect(text).toMatch(
      /A socket that is not root-owned \(a non-zero uid in `?ss -e`?\) is never counted as held by sshd/,
    );
    expect(text).not.toMatch(/A socket of a process that is not root-owned/);
    expect(text).toMatch(/ignored stale and unauthenticated connections are only counted, never named/);
    expect(text).not.toMatch(/connections to the ports sshd listens on/);
    expect(text).toMatch(
      /uses the local address of the session with each current sshd port; a specific ListenAddress is not modelled/,
    );
    expect(text).toMatch(
      /A failure to read the sessions gives its reason; when a session exists and sshd listens on no port, it also gives the remedy/,
    );
    expect(text).toMatch(/Outbound connections that sshd holds for port forwarding are not sessions/);
    expect(text).toMatch(
      /A failed detail names up to five affected session peers and ports \(a failure to read the sessions names none\)/,
    );
    expect(text).toMatch(
      /margin that also covers the `?ssh_access`? check, which runs first and is bounded at 20 seconds: a 15 second read deadline plus up to 5 seconds for a timed-out command to be killed/,
    );
    expect(text).not.toMatch(/bounded at 15 seconds/);
    expect(text).not.toMatch(/cannot be locked out further/);
    expect(text).not.toMatch(/names each affected session/);
  });

  it('documents the network trial codes and shared claim for deliverNetworkConfig in the proto and changelog', () => {
    for (const text of [flat(proto), flat(changelog)]) {
      expect(text).toMatch(/`?NETWORK_TRIAL_BUSY`?/);
      expect(text).toMatch(/`?NETWORK_TRIAL_UNRESOLVED`?/);
      expect(text).toMatch(/`?NETPLAN_TRIAL_RESTORE_FAILED`?/);
      expect(text).toMatch(/shared (trial )?claim/);
    }
  });

  it('lists every firewall enum in the changelog', () => {
    for (const name of [
      'SetupFirewallAction',
      'SetupFirewallDefaultAction',
      'SetupFirewallProtocol',
      'SetupFirewallStepStatusKind',
      'FirewallState',
      'FirewallFailure',
    ]) {
      expect(changelog).toContain(`\`${name}\``);
    }
  });

  it('negative control: no text says first match wins, that false turns forwarding off, or that IPv6 forwarding is set', () => {
    for (const text of [zod, flat(proto), flat(changelog)]) {
      expect(text).not.toMatch(/first match wins/i);
      expect(text).not.toMatch(/false (disables|turns off|switches off)/i);
      expect(text).not.toMatch(/ipv6[^.]*forwarding[^.]*(is set|turns on|enabled)/i);
    }
    expect(zod).toMatch(/false leaves it as it is and never turns forwarding off/);
    expect(flat(proto)).toMatch(/false leaves it as it is/);
  });

  it('keeps internal ticket ids and organization names out of the public text', () => {
    for (const text of [zod, proto, changelog]) {
      expect(text).not.toMatch(/\b[A-Z]{2,6}-\d{3,}\b/);
      expect(text).not.toMatch(/hydrahost/i);
    }
  });

  it('says in the step detail description that a read failure gives its reason and the listens-nowhere remedy', () => {
    expect(String(applyFirewall.output.shape.steps.element.shape.detail.description)).toMatch(
      /A failure to read the sessions gives its reason; when a session exists and sshd listens on no port, it also gives the remedy/,
    );
  });

  it('allows chain and interface names in a step detail but not secrets or rule text', () => {
    expect(JSON.stringify(applyFirewall.output.shape.steps.element.shape.detail.description)).toMatch(
      /may name chains, interfaces and tools; never secrets, rule text or host files/i,
    );
  });
});
