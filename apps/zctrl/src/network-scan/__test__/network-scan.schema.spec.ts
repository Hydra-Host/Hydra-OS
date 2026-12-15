import { isIP } from 'node:net';

import { describe, expect, it } from 'vitest';

import { isCidr, networkScanSagaPayloadSchema } from '../network-scan.schema';

describe('networkScanSagaPayloadSchema', () => {
  it("accepts an IPv4 CIDR and keeps the hub's subnet string verbatim", () => {
    expect(networkScanSagaPayloadSchema.parse({ subnet: '10.0.0.0/24' }).subnet).toBe('10.0.0.0/24');
  });

  it("accepts an IPv6 CIDR and keeps the hub's subnet string verbatim", () => {
    expect(networkScanSagaPayloadSchema.parse({ subnet: 'fd00::/64' }).subnet).toBe('fd00::/64');
  });

  it('rejects a payload with no subnet because there is nothing to scan', () => {
    const result = networkScanSagaPayloadSchema.safeParse({});
    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(expect.objectContaining({ path: ['subnet'] }));
  });

  it('rejects a non-CIDR subnet with the Invalid CIDR notation message', () => {
    const result = networkScanSagaPayloadSchema.safeParse({ subnet: 'not-a-cidr' });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({ path: ['subnet'], message: expect.stringMatching(/Invalid CIDR notation/) }),
    );
  });

  it('accepts a /32 single-host route', () => {
    expect(networkScanSagaPayloadSchema.parse({ subnet: '10.0.0.1/32' }).subnet).toBe('10.0.0.1/32');
  });

  it('accepts a bare IP with no prefix as an implicit host route, matching Python ip_network', () => {
    expect(networkScanSagaPayloadSchema.parse({ subnet: '10.0.0.1' }).subnet).toBe('10.0.0.1');
  });

  it('rejects unknown payload keys so hub contract drift fails loudly', () => {
    const result = networkScanSagaPayloadSchema.safeParse({ subnet: '10.0.0.0/24', rogue: 'x' });
    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(expect.objectContaining({ code: 'unrecognized_keys' }));
  });
});

function nodeIsCidr(value: string): boolean {
  const slash = value.indexOf('/');
  if (slash === -1) return isIP(value) !== 0;
  const host = value.slice(0, slash);
  const prefix = value.slice(slash + 1);
  const family = isIP(host);
  if (family === 0) return false;
  if (/^\d+$/.test(prefix)) return Number(prefix) <= (family === 4 ? 32 : 128);
  return family === 4 && nodeIsIpv4Mask(prefix);
}

function nodeIsIpv4Mask(mask: string): boolean {
  if (isIP(mask) !== 4) return false;
  const bits = mask
    .split('.')
    .map((octet) => Number(octet).toString(2).padStart(8, '0'))
    .join('');
  return /^1*0*$/.test(bits) || /^0*1*$/.test(bits);
}

function fuzzInputs(count: number, seed: number): string[] {
  let state = seed;
  const random = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  const pick = (items: readonly string[]): string => items[Math.floor(random() * items.length)] ?? '';
  const ipv4 = [
    '10.0.0.1',
    '0.0.0.0',
    '255.255.255.255',
    '192.168.1.0',
    '256.0.0.1',
    '010.0.0.1',
    '10.0.0',
    '1e1.0.0.1',
  ];
  const hextets = ['0', '1', 'fe80', 'fd00', 'ffff', 'FFFF', '2001', 'db8', '00000', 'g', ''];
  const zones = ['', '', '', '%eth0', '%25eth0', '%', '%a.b:c-d', '%e_0'];
  const prefixes = [
    '0',
    '8',
    '24',
    '32',
    '33',
    '64',
    '128',
    '129',
    '',
    '08',
    '+8',
    '-1',
    ' 24',
    '255.255.255.0',
    '0.0.0.255',
    '255.0.255.0',
    '255.255.254.0',
    '0.0.1.255',
    '255.255.255.255',
    '0.0.0.0',
    '254.255.255.255',
    '255.255.255.00',
    'ffff::',
  ];
  const host = () => {
    if (random() < 0.35) return pick(ipv4);
    const groups = Array.from({ length: 1 + Math.floor(random() * 8) }, () => pick(hextets));
    if (random() < 0.5) groups.splice(Math.floor(random() * groups.length), 0, '');
    const tail = random() < 0.15 ? `:${pick(ipv4)}` : '';
    return groups.join(':') + tail + pick(zones);
  };
  return Array.from({ length: count }, () => {
    const value = host();
    return random() < 0.2 ? value : `${value}/${pick(prefixes)}`;
  });
}

describe('isCidr', () => {
  it.each([
    '10.0.0.0/24',
    '10.0.0.0/255.255.255.0',
    '10.0.0.0/0.0.0.255',
    '10.0.0.5',
    'fd00::/64',
    '::/0',
    '::1/128',
    'fe80::1%eth0/64',
    'fe80::1%eth0',
    '::ffff:10.0.0.1/120',
    '::ffff:10.0.0.1',
  ])('accepts %j', (value) => {
    expect(isCidr(value)).toBe(true);
  });

  it.each([
    '10.0.0.0/33',
    '10.0.0.0/255.0.255.0',
    '10.0.0.5/24%eth0',
    '010.0.0.0/8',
    'fd00::/129',
    'fd00::/ffff::',
    'fe80::1%/64',
    'fe80::1%e_0',
    '::ffff:10.0.0.01',
    '',
  ])('rejects %j', (value) => {
    expect(isCidr(value)).toBe(false);
  });

  it('matches the node:net classification on a fixed-seed fuzz', () => {
    let accepted = 0;
    for (const value of fuzzInputs(50_000, 4_191)) {
      const expected = nodeIsCidr(value);
      expect(isCidr(value), value).toBe(expected);
      if (expected) accepted++;
    }
    expect(accepted).toBeGreaterThan(5_000);
  });
});
