import type { NetworkInterfaceInfo } from 'node:os';

import { describe, expect, it } from 'vitest';

import { createOwnAddressCheck } from '../own-addresses.js';

function entry(address: string): NetworkInterfaceInfo {
  return { address, netmask: '255.255.255.0', family: 'IPv4', mac: '00:00:00:00:00:00', internal: false, cidr: null };
}

describe('createOwnAddressCheck', () => {
  const list = () => ({ eth0: [entry('192.168.200.1')], lo: [entry('127.0.0.1')], down: undefined });

  it('matches an address of any interface, loopback included', () => {
    const isOwn = createOwnAddressCheck(list);
    expect(isOwn('192.168.200.1')).toBe(true);
    expect(isOwn('127.0.0.1')).toBe(true);
  });

  it('does not match an address the zone controller does not hold', () => {
    expect(createOwnAddressCheck(list)('192.168.200.10')).toBe(false);
  });

  it('matches the IPv4-mapped form of an own address', () => {
    expect(createOwnAddressCheck(list)('::ffff:192.168.200.1')).toBe(true);
  });

  it('reads the interfaces on each call', () => {
    const entries = { eth0: [entry('192.168.200.1')] };
    const isOwn = createOwnAddressCheck(() => entries);
    expect(isOwn('192.168.200.2')).toBe(false);
    entries.eth0.push(entry('192.168.200.2'));
    expect(isOwn('192.168.200.2')).toBe(true);
  });
});
