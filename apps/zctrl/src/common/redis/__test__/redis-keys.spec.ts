import { describe, expect, it } from 'vitest';

import {
  deviceSecret,
  deviceTelemetryPattern,
  discoveryFetch,
  discoveryIso,
  discoveryPending,
  ipxeChainHit,
  ipxeChainHitPattern,
  ipxeGiveup,
  liveContact,
  normalizeDiscoveryMac,
} from '../hub-wire-keys';
import { dhcpClientLease, liveKernelIp, zctrlInstanceVersion } from '../redis-keys';

const DEVICE_ID = '11111111-2222-3333-4444-555555555555';

describe('redis-keys: ipxe chain-hit marker', () => {
  it('keys the marker on the normalized mac beside the pending key', () => {
    expect(ipxeChainHit('00:11:22:33:44:55')).toBe('ipxe:chain:00:11:22:33:44:55');
    expect(ipxeChainHit('00:11:22:33:44:55')).not.toBe(discoveryPending('00:11:22:33:44:55'));
  });

  it('globs every chain marker in the zone', () => {
    expect(ipxeChainHitPattern()).toBe('ipxe:chain:*');
    expect(ipxeChainHit('00:11:22:33:44:55').startsWith(ipxeChainHitPattern().slice(0, -1))).toBe(true);
  });

  it('keys the give-up marker on the same normalized mac under its own segment', () => {
    expect(ipxeGiveup('00:11:22:33:44:55')).toBe('ipxe:giveup:00:11:22:33:44:55');
  });
});

describe('redis-keys: boot handoff markers', () => {
  it('keys the image fetch on the mac and the iso fetch on the device', () => {
    expect(discoveryFetch('00:11:22:33:44:55')).toBe('discovery:fetch:00:11:22:33:44:55');
    expect(discoveryIso(DEVICE_ID)).toBe(`discovery:iso:${DEVICE_ID}`);
  });

  it('keys live contact and its kernel ip index on the address', () => {
    expect(liveContact('10.20.30.40')).toBe('live:contact:10.20.30.40');
    expect(liveKernelIp('10.20.30.40')).toBe('live:kernel-ip:10.20.30.40');
  });

  it('keys the dhcp client lease on the mac', () => {
    expect(dhcpClientLease('00:11:22:33:44:55')).toBe('dhcp:client:00:11:22:33:44:55');
  });
});

describe('redis-keys: discovery mac normalizer', () => {
  it('turns every twelve-digit form into lowercase colon-separated octets', () => {
    expect(normalizeDiscoveryMac('00-11-22-33-44-55')).toBe('00:11:22:33:44:55');
    expect(normalizeDiscoveryMac('00.11.22.33.44.55')).toBe('00:11:22:33:44:55');
    expect(normalizeDiscoveryMac('0011.2233.4455')).toBe('00:11:22:33:44:55');
    expect(normalizeDiscoveryMac('00:11:22:33:44:55')).toBe('00:11:22:33:44:55');
    expect(normalizeDiscoveryMac('AA:BB:CC:DD:EE:FF')).toBe('aa:bb:cc:dd:ee:ff');
    expect(normalizeDiscoveryMac('001122334455')).toBe('00:11:22:33:44:55');
  });

  it('only lowercases and swaps separators when the digits do not make six octets', () => {
    expect(normalizeDiscoveryMac('00-11-22')).toBe('00:11:22');
    expect(normalizeDiscoveryMac('')).toBe('');
  });

  it('keys the pending and chain-hit markers on the same normalized form', () => {
    const mac = normalizeDiscoveryMac('00-11-22-33-44-55');
    expect(discoveryPending(mac)).toBe('discovery:pending:00:11:22:33:44:55');
    expect(ipxeChainHit(mac)).toBe('ipxe:chain:00:11:22:33:44:55');
  });
});

describe('redis-keys: sealed device-secret atom', () => {
  it('builds the per-(device, purpose, kind) key under the secrets segment', () => {
    expect(deviceSecret(DEVICE_ID, 'BMC', 'USER')).toBe(`device:${DEVICE_ID}:secrets:bmc:user`);
  });

  it('lowercases purpose and kind so it addresses the identical key the hub writes', () => {
    expect(deviceSecret(DEVICE_ID, 'Console', 'Cert')).toBe(`device:${DEVICE_ID}:secrets:console:cert`);
  });

  it('the metrics-eligibility scan globs the device-metadata atom, not the secret', () => {
    expect(deviceTelemetryPattern()).toBe('device:*:telemetry');
  });
});

describe('redis-keys: per-instance version key', () => {
  // The literal is a cross-app contract: apps/local-lab scans for it to find the spoke's sync version.
  it('keeps the wire prefix in the bytes after the identifier rename', () => {
    expect(zctrlInstanceVersion('zctrl-a', 'full:0a1b2c3d')).toBe('bridge:zctrl-a:version:full:0a1b2c3d');
  });
});
