// Pins which resolved remote_write addresses the SSRF check reports, including IPv4-mapped IPv6 in dotted form.
import { describe, expect, it } from 'vitest';

import { firstBlockedAddress } from '../remote-write-ssrf';

const at = (...addresses: string[]): Array<{ address: string }> => addresses.map((address) => ({ address }));

describe('firstBlockedAddress', () => {
  it.each([
    ['public ipv4', at('8.8.8.8'), null],
    ['public ipv6', at('2606:4700::1111'), null],
    ['an exempt ipv4', at('192.0.0.9'), null],
    ['an exempt ipv6', at('2001:1::1'), null],
    ['a non-ip entry', at('not-an-ip'), null],
    ['private ipv4', at('10.1.2.3'), '10.1.2.3'],
    ['loopback ipv6', at('::1'), '::1'],
    ['ula ipv6', at('fd00::1'), 'fd00::1'],
    ['dotted ipv4-mapped private', at('::ffff:192.168.1.1'), '::ffff:192.168.1.1'],
    ['hex ipv4-mapped private', at('::ffff:a00:1'), '::ffff:a00:1'],
    ['dotted ipv4-mapped public', at('::ffff:8.8.8.8'), null],
    ['the low end of the shared address range', at('100.64.0.1'), '100.64.0.1'],
    ['the high end of the shared address range', at('100.127.255.254'), '100.127.255.254'],
    ['an ipv4-mapped shared address', at('::ffff:100.64.0.1'), '::ffff:100.64.0.1'],
    ['an address just below the shared address range', at('100.63.255.255'), null],
    ['an address just above the shared address range', at('100.128.0.0'), null],
    ['the first blocked entry', at('8.8.8.8', '127.0.0.1', '10.0.0.1'), '127.0.0.1'],
    ['a dotted ipv4-mapped private with a top octet', at('::ffff:10.0.0.255'), '::ffff:10.0.0.255'],
    ['a dotted ipv4-mapped form with a 256 octet', at('::ffff:10.0.0.256'), null],
    ['an embedded ipv4 form with a 256 octet', at('1:2:3:4:5:6:10.0.0.256'), null],
    ['a 256 octet before a blocked entry', at('::ffff:127.0.0.256', '::ffff:127.0.0.1'), '::ffff:127.0.0.1'],
  ])('reports %s', (_label, resolved, expected) => {
    expect(firstBlockedAddress(resolved)).toBe(expected);
  });
});
