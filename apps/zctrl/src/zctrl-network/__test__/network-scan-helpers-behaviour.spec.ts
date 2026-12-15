// Pins the exact outputs of the pure network-scan helpers (MAC, arp/ip-neigh/nmap parsers, CIDR, budget).
// Pure inputs only: no runner, no sockets, no timers.
import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import {
  cidrContains,
  computeScanBudgetMs,
  discoveryTimeoutSeconds,
  normalizeMac,
  parseArpAnOutput,
  parseIpNeighbourJson,
  parseNmapGreppableOutput,
  tryParseCidr,
} from '../network-scan.service';
import type { NetworkConfig } from '../network.config';

function net(cidr: string) {
  const parsed = tryParseCidr(cidr);
  if (parsed === null) throw new Error(`unparsable ${cidr}`);
  return parsed;
}

function quietLogger() {
  const logger = new Logger('pin');
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  return { logger, warn };
}

const DEFAULT_CONFIG: NetworkConfig = {
  maxConcurrentScans: 10,
  defaultScanTimeout: 60,
  ipmiTimeoutMs: 750,
  ipmiPort: 623,
  redfishTimeoutMs: 4000,
  nmapMinParallelism: 100,
  nmapMinRate: 256,
  nmapMaxRetries: 1,
  nmapPrivileged: true,
};

const V6_2001_DB8 = '0010000000000001' + '0000110110111000';

describe('normalizeMac', () => {
  it.each([
    ['AA:BB:CC:DD:EE:FF', 'aa:bb:cc:dd:ee:ff'],
    ['0:1:2:a:b:c', '00:01:02:0a:0b:0c'],
    ['000a:1:2:3:4:5', '0a:01:02:03:04:05'],
    ['100:1:2:3:4:5', '100:01:02:03:04:05'],
    ['aa-bb-cc-dd-ee-ff', 'aa-bb-cc-dd-ee-ff'],
    ['AA-BB-CC-DD-EE-FF', 'aa-bb-cc-dd-ee-ff'],
    ['AA:BB:CC:DD:EE', 'aa:bb:cc:dd:ee'],
    ['aa:bb:cc:dd:ee:ff:00', 'aa:bb:cc:dd:ee:ff:00'],
    ['aa:bb:cc:dd:ee:zz', 'aa:bb:cc:dd:ee:zz'],
    ['AA:BB::DD:EE:FF', 'aa:bb::dd:ee:ff'],
    ['', ''],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeMac(input)).toBe(expected);
  });
});

describe('parseNmapGreppableOutput', () => {
  it('keeps the up hosts in first-seen order without duplicates', () => {
    const stdout = [
      '# Nmap 7.94 scan initiated Mon Dec  9 12:00:00 2026 as: nmap -sn -oG - 10.0.0.0/24',
      'Host: 10.0.0.1 (gw.local)\tStatus: Up',
      'Host: 10.0.0.5 ()\tStatus: Up',
      'Host: 10.0.0.7 ()\tStatus: Down',
      'Host: 10.0.0.5 ()\tStatus: Up',
      '   Host: 10.0.0.9\tStatus: Up   ',
      'Host: 10.0.0.10 (x)\tStatus: Upgrade',
      'host: 10.0.0.11 ()\tStatus: Up',
      'Host: 10.0.0.12 ()\tPorts: 22/open/tcp//ssh///',
      'Host: 10.0.0.20 ()\tStatus: Up\r',
      'Host: 10.0.0.30 (name with spaces) Status: Up',
      'Host: fe80::1 ()\tStatus: Up',
      'Host:',
      '',
      '# Nmap done at Mon Dec  9 12:00:02 2026 -- 256 IP addresses (6 hosts up) scanned in 2.10 seconds',
    ].join('\n');
    expect(parseNmapGreppableOutput(stdout)).toStrictEqual([
      '10.0.0.1',
      '10.0.0.5',
      '10.0.0.9',
      '10.0.0.20',
      '10.0.0.30',
      'fe80::1',
    ]);
  });

  it('returns nothing for empty or unrelated output', () => {
    expect(parseNmapGreppableOutput('')).toStrictEqual([]);
    expect(parseNmapGreppableOutput('Starting Nmap\nNmap done: 0 IP addresses\n')).toStrictEqual([]);
  });
});

describe('parseIpNeighbourJson', () => {
  const hosts = new Set(['10.0.0.5', '10.0.0.6', '10.0.0.7', '10.0.0.9', '10.0.0.10']);
  const stdout = JSON.stringify([
    { dst: '10.0.0.5', dev: 'eth0', lladdr: 'AA:BB:CC:00:11:22', state: ['REACHABLE'] },
    { dst: '10.0.0.6', dev: 'eth0', state: ['FAILED'] },
    { dst: '10.0.0.7', dev: 'eth0', lladdr: 'aa:bb:cc:00:11:33', state: ['STALE'] },
    { dst: '10.0.0.8', dev: 'eth0', lladdr: 'aa:bb:cc:00:11:44', state: ['REACHABLE'] },
    { dst: '10.0.0.5', dev: 'eth0', lladdr: 'aa:bb:cc:00:11:22', state: ['DELAY'] },
    { dst: '10.0.0.7', dev: 'eth0', lladdr: 'de:ad:be:ef:00:01', state: ['STALE'] },
    null,
    'string',
    42,
    [],
    { dst: 10, lladdr: 'aa:bb:cc:00:11:99' },
    { dst: '10.0.0.9', lladdr: '' },
    { dst: '10.0.0.9', lladdr: 7 },
    { dst: '10.0.0.10', dev: 'eth0', lladdr: '0:1:2:3:4:5', state: ['PERMANENT'] },
  ]);

  it('maps in-scope hosts to normalized MACs and keeps the first of a conflict', () => {
    const { logger, warn } = quietLogger();
    expect(parseIpNeighbourJson(stdout, hosts, logger, 'job-1')).toStrictEqual({
      '10.0.0.5': 'aa:bb:cc:00:11:22',
      '10.0.0.7': 'aa:bb:cc:00:11:33',
      '10.0.0.10': '00:01:02:03:04:05',
    });
    expect(warn.mock.calls).toStrictEqual([
      [
        'IP 10.0.0.7 seen with multiple MACs, keeping first: aa:bb:cc:00:11:33 (ignoring de:ad:be:ef:00:01) [service-network-scan] job=job-1',
      ],
    ]);
  });

  it('defaults the job id to empty in the conflict warning', () => {
    const { logger, warn } = quietLogger();
    parseIpNeighbourJson(stdout, hosts, logger);
    expect(warn.mock.calls).toStrictEqual([
      [
        'IP 10.0.0.7 seen with multiple MACs, keeping first: aa:bb:cc:00:11:33 (ignoring de:ad:be:ef:00:01) [service-network-scan] job=',
      ],
    ]);
  });

  it('parses without a logger', () => {
    expect(parseIpNeighbourJson(stdout, hosts)).toStrictEqual({
      '10.0.0.5': 'aa:bb:cc:00:11:22',
      '10.0.0.7': 'aa:bb:cc:00:11:33',
      '10.0.0.10': '00:01:02:03:04:05',
    });
  });

  it('returns an empty map for empty or non-array JSON', () => {
    expect(parseIpNeighbourJson('', hosts)).toStrictEqual({});
    expect(parseIpNeighbourJson('[]', hosts)).toStrictEqual({});
    expect(parseIpNeighbourJson('{}', hosts)).toStrictEqual({});
    expect(parseIpNeighbourJson('null', hosts)).toStrictEqual({});
    expect(parseIpNeighbourJson('"x"', hosts)).toStrictEqual({});
  });

  it('throws on malformed JSON', () => {
    expect(() => parseIpNeighbourJson('not json', hosts)).toThrow(SyntaxError);
    expect(() => parseIpNeighbourJson('[{"dst":"10.0.0.5"', hosts)).toThrow(SyntaxError);
  });

  it('ignores every neighbour when the host set is empty', () => {
    expect(parseIpNeighbourJson(stdout, new Set())).toStrictEqual({});
  });
});

describe('parseArpAnOutput', () => {
  const hosts = new Set(['10.0.0.5', '10.0.0.6', '10.0.0.7', '10.0.0.9', '10.0.0.10']);
  const stdout = [
    '? (10.0.0.5) at aa:bb:cc:0:11:22 on en0 ifscope [ethernet]',
    '? (10.0.0.6) at (incomplete) on en0 ifscope [ethernet]',
    '? (10.0.0.6) at <incomplete> on eth0',
    '? (10.0.0.7) at AA:BB:CC:00:11:33 on en0 ifscope permanent [ethernet]',
    '? (10.0.0.8) at aa:bb:cc:00:11:44 on en0 ifscope [ethernet]',
    'gateway (10.0.0.5) at aa:bb:cc:00:11:22 on en0 ifscope [ethernet]',
    '? (10.0.0.7) at de:ad:be:ef:00:01 on en0 ifscope [ethernet]',
    '? (10.0.0.9) at aa:bb:cc:00:11:55 [ether] on eth0',
    '? (10.0.0.10) at aa-bb-cc-00-11-66 on en0',
    'garbage line',
    '',
  ].join('\n');

  it('maps in-scope hosts to normalized MACs and keeps the first of a conflict', () => {
    const { logger, warn } = quietLogger();
    expect(parseArpAnOutput(stdout, hosts, logger, 'job-2')).toStrictEqual({
      '10.0.0.5': 'aa:bb:cc:00:11:22',
      '10.0.0.7': 'aa:bb:cc:00:11:33',
    });
    expect(warn.mock.calls).toStrictEqual([
      [
        'IP 10.0.0.7 seen with multiple MACs, keeping first: aa:bb:cc:00:11:33 (ignoring de:ad:be:ef:00:01) [service-network-scan] job=job-2',
      ],
    ]);
  });

  it('defaults the job id to empty and tolerates a missing logger', () => {
    const { logger, warn } = quietLogger();
    parseArpAnOutput(stdout, hosts, logger);
    expect(warn.mock.calls).toStrictEqual([
      [
        'IP 10.0.0.7 seen with multiple MACs, keeping first: aa:bb:cc:00:11:33 (ignoring de:ad:be:ef:00:01) [service-network-scan] job=',
      ],
    ]);
    expect(parseArpAnOutput(stdout, hosts)).toStrictEqual({
      '10.0.0.5': 'aa:bb:cc:00:11:22',
      '10.0.0.7': 'aa:bb:cc:00:11:33',
    });
  });

  it('returns an empty map for empty output or an empty host set', () => {
    expect(parseArpAnOutput('', hosts)).toStrictEqual({});
    expect(parseArpAnOutput(stdout, new Set())).toStrictEqual({});
  });
});

describe('tryParseCidr', () => {
  it.each([
    ['10.0.0.0/24', { family: 4, networkInt: 167772160, prefix: 24 }],
    ['10.0.0.77/24', { family: 4, networkInt: 167772160, prefix: 24 }],
    ['10.0.0.0/024', { family: 4, networkInt: 167772160, prefix: 24 }],
    ['192.168.1.1', { family: 4, networkInt: 3232235777, prefix: 32 }],
    ['10.1.2.3/32', { family: 4, networkInt: 167838211, prefix: 32 }],
    ['0.0.0.0/0', { family: 4, networkInt: 0, prefix: 0 }],
    ['255.255.255.255/0', { family: 4, networkInt: 0, prefix: 0 }],
    ['255.255.255.255/1', { family: 4, networkInt: 2147483648, prefix: 1 }],
    ['255.255.255.255', { family: 4, networkInt: 4294967295, prefix: 32 }],
  ])('parses IPv4 %j', (input, expected) => {
    expect(tryParseCidr(input)).toStrictEqual(expected);
  });

  it.each([
    ['::/0', { family: 6, bits: '0'.repeat(128), prefix: 0 }],
    ['::', { family: 6, bits: '0'.repeat(128), prefix: 128 }],
    ['::1', { family: 6, bits: '0'.repeat(127) + '1', prefix: 128 }],
    ['2001:db8::/32', { family: 6, bits: V6_2001_DB8 + '0'.repeat(96), prefix: 32 }],
    ['2001:db8::1/64', { family: 6, bits: V6_2001_DB8 + '0'.repeat(96), prefix: 64 }],
    ['2001:0DB8:0000:0000:0000:0000:0000:0001/32', { family: 6, bits: V6_2001_DB8 + '0'.repeat(96), prefix: 32 }],
    ['2001:db8::/0128', { family: 6, bits: V6_2001_DB8 + '0'.repeat(96), prefix: 128 }],
    ['1::/16', { family: 6, bits: '0'.repeat(15) + '1' + '0'.repeat(112), prefix: 16 }],
    ['fe80::1%eth0/64', { family: 6, bits: '1111111010000000' + '0'.repeat(112), prefix: 64 }],
  ])('parses IPv6 %j', (input, expected) => {
    expect(tryParseCidr(input)).toStrictEqual(expected);
  });

  it.each([
    '',
    'abc',
    '/24',
    '10.0.0.0/',
    '10.0.0.0/33',
    '10.0.0.0/-1',
    '10.0.0.0/+24',
    '10.0.0.0/ 24',
    '10.0.0.0/24.0',
    '10.0.0.0/24/8',
    '256.0.0.0/8',
    '10.0.0/8',
    '010.0.0.0/8',
    '10.0.0.0 /24',
    '2001:db8::/129',
    '2001:db8::/',
    '::ffff:192.0.2.1/96',
    '::ffff:192.0.2.1',
    '1:2:3:4:5:6:7:8:9',
    ':::/64',
    '12345::/16',
  ])('rejects %j', (input) => {
    expect(tryParseCidr(input)).toBeNull();
  });
});

describe('cidrContains', () => {
  it.each([
    ['192.168.1.0/24', '192.168.1.0', true],
    ['192.168.1.0/24', '192.168.1.255', true],
    ['192.168.1.0/24', '192.168.1.10', true],
    ['192.168.1.0/24', '192.168.2.0', false],
    ['192.168.1.0/24', '192.168.0.255', false],
    ['192.168.1.0/24', '192.168.1.10/32', false],
    ['192.168.1.0/24', '::1', false],
    ['192.168.1.0/24', '::ffff:192.168.1.10', false],
    ['192.168.1.0/24', 'not-an-ip', false],
    ['192.168.1.0/24', '', false],
    ['0.0.0.0/0', '0.0.0.0', true],
    ['0.0.0.0/0', '255.255.255.255', true],
    ['0.0.0.0/0', '::', false],
    ['10.1.2.3', '10.1.2.3', true],
    ['10.1.2.3/32', '10.1.2.4', false],
    ['10.0.0.0/31', '10.0.0.1', true],
    ['10.0.0.0/31', '10.0.0.2', false],
    ['2001:db8::/32', '2001:db8::', true],
    ['2001:db8::/32', '2001:db8:ffff:ffff:ffff:ffff:ffff:ffff', true],
    ['2001:db8::/32', '2001:DB8::abcd', true],
    ['2001:db8::/32', '2001:db9::', false],
    ['2001:db8::/32', '2001:db7:ffff:ffff:ffff:ffff:ffff:ffff', false],
    ['2001:db8::/32', '10.0.0.1', false],
    ['::/0', '::', true],
    ['::/0', 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', true],
    ['::/0', '::ffff:1.2.3.4', false],
    ['::/0', '0.0.0.0', false],
    ['::1', '::1', true],
    ['::1', '0:0:0:0:0:0:0:1', true],
    ['::1', '::2', false],
    ['fe80::/10', 'FE80::1', true],
    ['fe80::/10', 'febf::1', true],
    ['fe80::/10', 'fec0::1', false],
  ])('%j contains %j -> %j', (cidr, addr, expected) => {
    expect(cidrContains(net(cidr), addr)).toBe(expected);
  });

  it('compares against the stored network value without re-masking it', () => {
    expect(cidrContains({ family: 4, networkInt: 167772161, prefix: 24 }, '10.0.0.5')).toBe(false);
    expect(cidrContains({ family: 4, networkInt: 167772161, prefix: 0 }, '10.0.0.5')).toBe(true);
  });
});

describe('discoveryTimeoutSeconds', () => {
  it.each([
    [0, 60, null],
    [8, 60, null],
    [16, 60, null],
    [17, 60, 480],
    [21, 60, 480],
    [22, 60, 120],
    [23, 60, 120],
    [24, 60, 60],
    [30, 60, 60],
    [32, 60, 60],
    [64, 60, 60],
    [128, 60, 60],
    [24, 0, 0],
    [20, 7, 56],
    [22, 7, 14],
  ])('mask %j base %j -> %j', (mask, base, expected) => {
    expect(discoveryTimeoutSeconds(mask, base)).toBe(expected);
  });
});

describe('computeScanBudgetMs', () => {
  it.each([
    ['10.0.0.0/24', 120000],
    ['10.0.0.0/30', 68000],
    ['10.0.0.0/31', 68000],
    ['10.0.0.5/32', 68000],
    ['10.0.0.5', 68000],
    ['10.0.0.0/23', 180000],
    ['10.0.0.0/22', 180000],
    ['10.0.0.0/21', 540000],
    ['10.0.0.0/17', 540000],
    ['2001:db8::/120', 120000],
    ['2001:db8::/126', 68000],
    ['2001:db8::/64', 120000],
    ['::1', 68000],
  ])('default config %j -> %j ms', (subnet, expected) => {
    expect(computeScanBudgetMs(subnet, DEFAULT_CONFIG)).toBe(expected);
  });

  it.each(['10.0.0.0/16', '10.0.0.0/8', '0.0.0.0/0', '2001:db8::/16', 'garbage', '', '10.0.0.0/33'])(
    'returns null for %j',
    (subnet) => {
      expect(computeScanBudgetMs(subnet, DEFAULT_CONFIG)).toBeNull();
    },
  );

  it('bounds each batch by the slower probe family and caps the probe time', () => {
    const ipmiHeavy: NetworkConfig = {
      ...DEFAULT_CONFIG,
      maxConcurrentScans: 1,
      defaultScanTimeout: 10,
      ipmiTimeoutMs: 5000,
      redfishTimeoutMs: 1000,
    };
    expect(computeScanBudgetMs('10.0.0.0/31', ipmiHeavy)).toBe(41000);
    expect(computeScanBudgetMs('10.0.0.0/30', ipmiHeavy)).toBe(70000);
    expect(computeScanBudgetMs('10.0.0.0/24', { ...DEFAULT_CONFIG, maxConcurrentScans: 256 })).toBe(68000);
    expect(computeScanBudgetMs('10.0.0.0/24', { ...DEFAULT_CONFIG, maxConcurrentScans: 257 })).toBe(68000);
    expect(computeScanBudgetMs('10.0.0.0/30', { ...DEFAULT_CONFIG, maxConcurrentScans: 1 })).toBe(92000);
    expect(computeScanBudgetMs('10.0.0.0/29', { ...DEFAULT_CONFIG, maxConcurrentScans: 1 })).toBe(120000);
  });
});
