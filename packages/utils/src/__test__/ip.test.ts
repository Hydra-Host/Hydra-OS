import { describe, expect, it } from 'vitest';
import { isValidIpv6, parseCidrSpan, parseIpAddress } from '../ip';

describe('isValidIpv6', () => {
  it('accepts valid ipv6 forms', () => {
    expect(isValidIpv6('::')).toBe(true);
    expect(isValidIpv6('::1')).toBe(true);
    expect(isValidIpv6('2001:db8::1')).toBe(true);
    expect(isValidIpv6('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe(true);
    expect(isValidIpv6('fe80::1')).toBe(true);
    expect(isValidIpv6('::ffff:192.0.2.128')).toBe(true); // embedded ipv4
  });

  it('rejects malformed ipv6', () => {
    expect(isValidIpv6('')).toBe(false);
    expect(isValidIpv6('1.2.3.4')).toBe(false); // ipv4, not ipv6
    expect(isValidIpv6('1::2::3')).toBe(false); // more than one '::'
    expect(isValidIpv6('1:2:3:4:5:6:7:8:9')).toBe(false); // too many groups
    expect(isValidIpv6('12345::')).toBe(false); // group > 4 hex digits
    expect(isValidIpv6('gggg::')).toBe(false); // non-hex
    expect(isValidIpv6('1:2:3:4:5:6:7:8::')).toBe(false); // '::' with no room for a zero group
    expect(isValidIpv6('fe80::1%eth0')).toBe(false); // zone id
  });
});

describe('parseIpAddress', () => {
  it('parses ipv4 into a single-address span', () => {
    expect(parseIpAddress('10.0.0.5')).toEqual({ version: 4, first: 167772165n, last: 167772165n });
  });

  it('parses ipv6 into a single-address span', () => {
    expect(parseIpAddress('::1')).toEqual({ version: 6, first: 1n, last: 1n });
    expect(parseIpAddress('ffff::')?.first).toBe(0xffffn << 112n);
  });

  it('treats compressed and expanded ipv6 as equal', () => {
    expect(parseIpAddress('2001:db8::1')?.first).toBe(parseIpAddress('2001:db8:0:0:0:0:0:1')?.first);
  });

  it('trims surrounding whitespace', () => {
    expect(parseIpAddress('  10.0.0.5  ')?.first).toBe(167772165n);
  });

  it('returns null for invalid input', () => {
    expect(parseIpAddress('not-an-ip')).toBeNull();
    expect(parseIpAddress('256.0.0.1')).toBeNull();
    expect(parseIpAddress('')).toBeNull();
  });
});

describe('parseCidrSpan', () => {
  it('computes the ipv4 network span', () => {
    expect(parseCidrSpan('10.0.0.0/24')).toEqual({ version: 4, first: 167772160n, last: 167772415n });
  });

  it('treats a /32 as a single address', () => {
    expect(parseCidrSpan('10.0.0.5/32')).toEqual({ version: 4, first: 167772165n, last: 167772165n });
  });

  it('spans the whole space for /0', () => {
    expect(parseCidrSpan('0.0.0.0/0')).toEqual({ version: 4, first: 0n, last: (1n << 32n) - 1n });
  });

  it('masks host bits below the prefix length', () => {
    expect(parseCidrSpan('10.0.0.5/24')?.first).toBe(167772160n);
  });

  it('computes ipv6 network spans', () => {
    const span = parseCidrSpan('2001:db8::/32');
    expect(span).not.toBeNull();
    if (span) {
      expect(span.version).toBe(6);
      expect(span.first).toBe(parseIpAddress('2001:db8::')?.first);
      expect(span.last).toBe(span.first + (1n << 96n) - 1n);
    }
    expect(parseCidrSpan('::1/128')).toEqual({ version: 6, first: 1n, last: 1n });
  });

  it('returns null for malformed cidr', () => {
    expect(parseCidrSpan('10.0.0.0')).toBeNull(); // no length
    expect(parseCidrSpan('10.0.0.0/33')).toBeNull(); // length out of range
    expect(parseCidrSpan('10.0.0.0/-1')).toBeNull();
    expect(parseCidrSpan('2001:db8::/129')).toBeNull(); // v6 length out of range
    expect(parseCidrSpan('not-an-ip/24')).toBeNull();
  });

  it('rejects a prefix with a leading zero', () => {
    for (const cidr of ['192.0.2.0/08', '192.0.2.0/010', '192.0.2.0/024', '203.0.113.7/032', '2001:db8::/064']) {
      expect(parseCidrSpan(cidr), cidr).toBeNull();
    }
  });

  it('accepts canonical prefixes at the edges', () => {
    for (const cidr of ['0.0.0.0/0', '10.0.0.0/8', '203.0.113.7/32', '2001:db8::/64', '2001:db8::1/128']) {
      expect(parseCidrSpan(cidr), cidr).not.toBeNull();
    }
  });
});
