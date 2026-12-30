import { describe, expect, it, vi } from 'vitest';

import { dhcpLease } from '../../common/redis/hub-wire-keys.js';
import {
  describeClientBindingMode,
  enforceClientBinding,
  evaluateClientBinding,
  resolveClientBindingMode,
  type ClientBindingDeps,
} from '../client-device-binding.js';

const IP = '192.168.200.10';
const MAC = '52:54:00:da:02:01';
const DEVICE = '00000000-0000-0000-0000-000000000001';
const NETPLAN = `network:\n  ethernets:\n    eno1:\n      addresses:\n        - ${IP}/24\n`;

function lease(overrides: Partial<{ ip: string; mac: string; expiresAt: number }> = {}): string {
  return JSON.stringify({
    ip: overrides.ip ?? IP,
    mac: overrides.mac ?? MAC,
    hostname: null,
    expiresAt: overrides.expiresAt ?? Math.floor(Date.now() / 1000) + 3600,
  });
}

function deps(overrides: Partial<ClientBindingDeps> = {}): ClientBindingDeps {
  return {
    getRaw: vi.fn(async () => null),
    resolveDeviceIdByMac: vi.fn(async () => null),
    getNetplan: vi.fn(async () => null),
    ...overrides,
  };
}

describe('evaluateClientBinding — own address', () => {
  it('refuses the address of the zone controller itself even when a lease names the MAC', async () => {
    const getRaw = vi.fn(async () => lease());
    const d = deps({ getRaw, isOwnAddress: (ip) => ip === IP });

    const result = await evaluateClientBinding(d, { clientIp: IP, mac: MAC, deviceId: null }, 'job');

    expect(result).toEqual({ bound: false, reason: 'own-address' });
    expect(getRaw).not.toHaveBeenCalled();
  });

  it('keeps judging every other address by its lease', async () => {
    const d = deps({ getRaw: vi.fn(async () => lease()), isOwnAddress: () => false });

    const result = await evaluateClientBinding(d, { clientIp: IP, mac: MAC, deviceId: null }, 'job');

    expect(result).toEqual({ bound: true, reason: 'lease-match' });
  });
});

describe('evaluateClientBinding — DHCP lease is the primary evidence', () => {
  it('binds a FIRST-BOOT device that has only a MAC and a lease (no record, no netplan)', async () => {
    const d = deps({ getRaw: vi.fn(async (key) => (key === dhcpLease(IP) ? lease() : null)) });

    const result = await evaluateClientBinding(d, { clientIp: IP, mac: MAC, deviceId: null }, 'job');

    expect(result).toEqual({ bound: true, reason: 'lease-match' });
    expect(d.getNetplan).not.toHaveBeenCalled();
  });

  it('refuses a MAC-keyed request from an address leased to a different MAC', async () => {
    const d = deps({ getRaw: vi.fn(async () => lease({ mac: 'aa:bb:cc:dd:ee:ff' })) });

    const result = await evaluateClientBinding(d, { clientIp: IP, mac: MAC, deviceId: null }, 'job');

    expect(result).toEqual({ bound: false, reason: 'lease-other-device' });
  });

  it('ignores an expired lease rather than treating it as proof', async () => {
    const d = deps({ getRaw: vi.fn(async () => lease({ expiresAt: Math.floor(Date.now() / 1000) - 1 })) });

    const result = await evaluateClientBinding(d, { clientIp: IP, mac: MAC, deviceId: null }, 'job');

    expect(result.bound).toBe(false);
  });

  it('resolves the LEASE mac to a device for an id-keyed request, not a caller-supplied mac', async () => {
    const resolveDeviceIdByMac = vi.fn(async () => DEVICE);
    const d = deps({ getRaw: vi.fn(async () => lease()), resolveDeviceIdByMac });

    const result = await evaluateClientBinding(d, { clientIp: IP, deviceId: DEVICE, mac: null }, 'job');

    expect(result).toEqual({ bound: true, reason: 'lease-match' });
    expect(resolveDeviceIdByMac).toHaveBeenCalledWith(MAC, 'job');
  });

  it('refuses when the lease resolves to another device', async () => {
    const d = deps({ getRaw: vi.fn(async () => lease()), resolveDeviceIdByMac: vi.fn(async () => 'other-device') });

    const result = await evaluateClientBinding(d, { clientIp: IP, deviceId: DEVICE, mac: null }, 'job');

    expect(result).toEqual({ bound: false, reason: 'lease-other-device' });
  });

  it('falls back to a netplan static address when there is no lease', async () => {
    const d = deps({ getNetplan: vi.fn(async () => NETPLAN) });

    const result = await evaluateClientBinding(d, { clientIp: IP, deviceId: DEVICE, mac: null }, 'job');

    expect(result).toEqual({ bound: true, reason: 'netplan-match' });
  });

  it('falls back to netplan when the lease MAC is not in the device record yet', async () => {
    const d = deps({ getRaw: vi.fn(async () => lease()), getNetplan: vi.fn(async () => NETPLAN) });

    const result = await evaluateClientBinding(d, { clientIp: IP, deviceId: DEVICE, mac: null }, 'job');

    expect(result).toEqual({ bound: true, reason: 'netplan-match' });
    expect(d.resolveDeviceIdByMac).toHaveBeenCalledWith(MAC, 'job');
  });

  it('refuses with no-netplan when the lease MAC is unknown and the netplan does not list the address', async () => {
    const d = deps({ getRaw: vi.fn(async () => lease()) });

    const result = await evaluateClientBinding(d, { clientIp: IP, deviceId: DEVICE, mac: null }, 'job');

    expect(result).toEqual({ bound: false, reason: 'no-netplan' });
  });

  it('refuses, without claiming ownership, when the lookup itself fails', async () => {
    const d = deps({
      getRaw: vi.fn(async () => {
        throw new Error('redis down');
      }),
    });

    const result = await evaluateClientBinding(d, { clientIp: IP, mac: MAC, deviceId: null }, 'job');

    expect(result).toEqual({ bound: false, reason: 'lookup-error' });
  });

  it('refuses when there is no client address at all', async () => {
    const result = await evaluateClientBinding(deps(), { clientIp: '', mac: MAC, deviceId: null }, 'job');
    expect(result.bound).toBe(false);
  });
});

describe('observe vs enforce', () => {
  const ctx = { route: 'initrd', clientIp: IP, subject: 'brokkr-discovery-x.img', jobId: 'job' };

  it('defaults to enforce and refuses an unbound caller', async () => {
    expect(resolveClientBindingMode({})).toBe('enforce');
    expect(resolveClientBindingMode({ BRIDGE_DEVICE_BINDING_MODE: 'bogus' })).toBe('enforce');
    await expect(enforceClientBinding({ bound: false, reason: 'no-lease' }, 'enforce', ctx)).resolves.toBe(false);
  });

  it('serves an unbound caller only when observe is set', async () => {
    expect(resolveClientBindingMode({ BRIDGE_DEVICE_BINDING_MODE: ' observe ' })).toBe('observe');
    await expect(enforceClientBinding({ bound: false, reason: 'no-lease' }, 'observe', ctx)).resolves.toBe(true);
  });

  it('always serves a bound caller in either mode', async () => {
    await expect(enforceClientBinding({ bound: true, reason: 'lease-match' }, 'enforce', ctx)).resolves.toBe(true);
    await expect(enforceClientBinding({ bound: true, reason: 'lease-match' }, 'observe', ctx)).resolves.toBe(true);
  });

  it('announces observe mode at boot, and says nothing when enforcing', () => {
    expect(describeClientBindingMode('observe')).toMatch(/LOGGED BUT NOT ENFORCED/);
    expect(describeClientBindingMode('observe')).toMatch(/iPXE chain/);
    expect(describeClientBindingMode('observe')).toMatch(/then set BRIDGE_DEVICE_BINDING_MODE to 'enforce'\.$/);
    expect(describeClientBindingMode('enforce')).toBeNull();
  });
});
