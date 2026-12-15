// Pins parseIpv6/isIpv6 to node:net isIPv6 through committed vectors and a fixed-seed fuzz, and checks
// the parsed groups against the ip.ts parser. ipv6ToBigInt keeps its stricter grammar.
import { isIPv6 } from 'node:net';

import { describe, expect, it } from 'vitest';

import { ipv6ToBigInt, isIpv6, parseCidrSpan, parseIpAddress, parseIpv6 } from '..';
import vectorFile from '../ipv6.vectors.json';

function groupsToBigInt(groups: readonly number[]): bigint {
  return groups.reduce((acc, group) => (acc << 16n) + BigInt(group), 0n);
}

function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
}

function fuzzInputs(count: number, seed: number): string[] {
  const random = seededRandom(seed);
  const pick = (items: readonly string[]): string => items[Math.floor(random() * items.length)] ?? '';
  const hexGroup = () =>
    Array.from({ length: Math.floor(random() * 6) }, () => pick([...'0123456789abcdefABCDEF'])).join('');
  const octet = () =>
    pick(['0', '1', '9', '10', '99', '100', '199', '200', '249', '250', '255', '256', '00', '01', '010', '']);
  const inputs: string[] = [];
  for (let i = 0; i < count; i++) {
    const groups = Array.from({ length: Math.floor(random() * 10) }, () => (random() < 0.12 ? '' : hexGroup()));
    let input = groups.join(':');
    if (random() < 0.25) input = pick(['::', ':', '']) + input + pick(['::', ':', '']);
    if (random() < 0.25) {
      const dotted = [octet(), octet(), octet(), octet(), octet()].slice(0, 3 + Math.floor(random() * 3)).join('.');
      input += (input.endsWith(':') ? '' : ':') + dotted;
    }
    if (random() < 0.1) input += `%${pick(['eth0', '1', 'a.b', 'x:y', '-', '', 'a b', '%1', 'é', 'lo0'])}`;
    inputs.push(input);
  }
  return inputs;
}

describe('ipv6 vectors', () => {
  it.each(vectorFile.vectors)('$input agrees with node:net', ({ input, valid }) => {
    expect(isIPv6(input)).toBe(valid);
    expect(isIpv6(input)).toBe(valid);
  });

  it.each(vectorFile.vectors.filter((vector) => vector.valid))('parses $input', ({ input, groups, zoneId }) => {
    expect(parseIpv6(input)).toEqual({ groups, zoneId });
  });

  it.each(vectorFile.vectors.filter((vector) => !vector.valid))('rejects $input', ({ input }) => {
    expect(parseIpv6(input)).toBeNull();
  });
});

describe('parseIpv6', () => {
  it('expands :: at the start, middle and end', () => {
    expect(parseIpv6('::1')?.groups).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv6('2001:db8::1')?.groups).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv6('2001:db8::')?.groups).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0]);
  });

  it('reads a full address and a dotted tail into eight 16-bit groups', () => {
    expect(parseIpv6('2001:0db8:0000:0000:0000:0000:0000:0001')?.groups).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
    expect(parseIpv6('::ffff:192.168.0.1')?.groups).toEqual([0, 0, 0, 0, 0, 0xffff, 0xc0a8, 0x0001]);
  });

  it('returns the zone id separately', () => {
    expect(parseIpv6('fe80::1%eth0')).toEqual({ groups: [0xfe80, 0, 0, 0, 0, 0, 0, 1], zoneId: 'eth0' });
    expect(parseIpv6('::1')?.zoneId).toBeNull();
  });

  it('rejects a second ::, a :: with no zero group to stand for, and a leading-zero dotted octet', () => {
    expect(parseIpv6('2001::db8::1')).toBeNull();
    expect(parseIpv6('1:2:3:4::5:6:7:8')).toBeNull();
    expect(parseIpv6('::ffff:010.0.0.1')).toBeNull();
  });

  it('matches node:net and the ip.ts parser on a fixed-seed fuzz', () => {
    let valid = 0;
    for (const input of fuzzInputs(20_000, 20_261_112)) {
      const parsed = parseIpv6(input);
      expect(parsed !== null, input).toBe(isIPv6(input));
      if (parsed === null) continue;
      valid++;
      const address = parsed.zoneId === null ? input : input.slice(0, input.indexOf('%'));
      expect(groupsToBigInt(parsed.groups), input).toBe(parseIpAddress(address)?.first);
    }
    expect(valid).toBeGreaterThan(500);
  });
});

describe('ipv6ToBigInt stays strict', () => {
  it('still rejects the dotted tail and zone ids that parseIpv6 accepts', () => {
    expect(isIpv6('::ffff:192.168.0.1')).toBe(true);
    expect(ipv6ToBigInt('::ffff:192.168.0.1')).toBeNull();
    expect(isIpv6('fe80::1%eth0')).toBe(true);
    expect(ipv6ToBigInt('fe80::1%eth0')).toBeNull();
    expect(parseCidrSpan('fe80::1%eth0/64')).toBeNull();
  });
});

describe('ipv6ToBigInt values', () => {
  it.each([
    ['::', 0n],
    ['::1', 1n],
    ['1::', 0x0001_0000_0000_0000_0000_0000_0000_0000n],
    ['1::1', 0x0001_0000_0000_0000_0000_0000_0000_0001n],
    ['2001:db8::', 0x2001_0db8_0000_0000_0000_0000_0000_0000n],
    ['2001:DB8::8a2e:370:7334', 0x2001_0db8_0000_0000_0000_8a2e_0370_7334n],
    ['fe80::1:2', 0xfe80_0000_0000_0000_0000_0000_0001_0002n],
    ['::ffff:c0a8:1', 0x0000_0000_0000_0000_0000_ffff_c0a8_0001n],
    ['1:2:3:4:5:6:7::', 0x0001_0002_0003_0004_0005_0006_0007_0000n],
    ['::2:3:4:5:6:7:8', 0x0000_0002_0003_0004_0005_0006_0007_0008n],
    ['1:2:3:4:5:6:7:8', 0x0001_0002_0003_0004_0005_0006_0007_0008n],
    ['0001:02:003:4:0:00:000:0000', 0x0001_0002_0003_0004_0000_0000_0000_0000n],
    ['ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff', (1n << 128n) - 1n],
  ])('%s -> %s', (input, expected) => {
    expect(ipv6ToBigInt(input)).toBe(expected);
  });

  it.each([
    '',
    ':',
    ':::',
    '1::2::3',
    '1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:8:9',
    '1:2:3:4:5:6:7:8::',
    ':1:2:3:4:5:6:7',
    '1:2:3:4:5:6:7:',
    '12345::',
    'g::1',
    ' ::1',
    '::1 ',
    '::ffff:1.2.3.4',
    'fe80::1%eth0',
    'fe80::1%',
  ])('rejects %j', (input) => {
    expect(ipv6ToBigInt(input)).toBeNull();
  });
});
