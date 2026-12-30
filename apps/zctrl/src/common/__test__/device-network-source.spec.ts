// Proves isDeviceNetworkSource accepts loopback, RFC1918 and served sources and refuses the rest.
import { describe, expect, it } from 'vitest';

import { isDeviceNetworkSource } from '../device-network-source.js';

describe('isDeviceNetworkSource', () => {
  it.each(['127.0.0.1', '::1', '10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.5.5'])(
    'accepts loopback and private address %s',
    (address) => {
      expect(isDeviceNetworkSource(address, [])).toBe(true);
    },
  );

  it('accepts an address inside a served CIDR', () => {
    expect(isDeviceNetworkSource('198.51.100.7', ['203.0.113.0/24', '198.51.100.0/24'])).toBe(true);
  });

  it('accepts a non-private address only when a served CIDR holds it', () => {
    expect(isDeviceNetworkSource('192.0.2.2', [])).toBe(false);
    expect(isDeviceNetworkSource('192.0.2.2', ['198.51.100.0/24'])).toBe(false);
    expect(isDeviceNetworkSource('192.0.2.2', ['192.0.2.0/24'])).toBe(true);
  });

  it('normalizes an IPv4-mapped address', () => {
    expect(isDeviceNetworkSource('::ffff:10.0.0.4', [])).toBe(true);
    expect(isDeviceNetworkSource('::FFFF:192.168.1.4', [])).toBe(true);
    expect(isDeviceNetworkSource('::ffff:192.0.2.2', [])).toBe(false);
    expect(isDeviceNetworkSource('::ffff:198.51.100.7', ['198.51.100.0/24'])).toBe(true);
  });

  it('does not normalize the hex form of a mapped address', () => {
    expect(isDeviceNetworkSource('::ffff:c0a8:105', ['0.0.0.0/0'])).toBe(false);
  });

  it('refuses a public address', () => {
    expect(isDeviceNetworkSource('203.0.113.9', [])).toBe(false);
    expect(isDeviceNetworkSource('8.8.8.8', ['198.51.100.0/24'])).toBe(false);
  });

  it('refuses an empty or unparsable address', () => {
    expect(isDeviceNetworkSource('', ['0.0.0.0/0'])).toBe(false);
    expect(isDeviceNetworkSource('::ffff:', ['0.0.0.0/0'])).toBe(false);
    expect(isDeviceNetworkSource('not-an-ip', ['0.0.0.0/0'])).toBe(false);
    expect(isDeviceNetworkSource('2001:db8::1', [])).toBe(false);
  });
});
