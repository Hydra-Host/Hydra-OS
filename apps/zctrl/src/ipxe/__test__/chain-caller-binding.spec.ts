import { describe, expect, it, vi } from 'vitest';

import { dhcpLease } from '../../common/redis/hub-wire-keys';
import { deviceRecordSchema, type DeviceRecord } from '../../device-record/device-record.schema';
import { ResolveOutcome, type ResolveResult } from '../../device-record/device-record.service';
import type { ClientBindingDeps, ClientBindingMode } from '../../device-record/client-device-binding';
import { logWarning } from '../../logger/logger.service';
import {
  createChainCallerBinding,
  isAwaitingFirstBoot,
  type DeviceChainCallerQuery,
  type NamedChainCallerQuery,
} from '../chain-caller-binding';

vi.mock('../../logger/logger.service', () => ({
  logInfo: vi.fn(async () => {}),
  logError: vi.fn(async () => {}),
  logWarning: vi.fn(async () => {}),
  logDebug: vi.fn(async () => {}),
}));

const IP = '192.168.200.10';
const MAC = '52:54:00:da:02:01';
const OTHER_MAC = 'aa:bb:cc:dd:ee:ff';
const DEVICE = 'abcdef00-0000-0000-0000-000000000002';
const NETPLAN = `network:\n  ethernets:\n    eno1:\n      addresses:\n        - ${IP}/24\n`;

function lease(mac: string): string {
  return JSON.stringify({ ip: IP, mac, hostname: null, expiresAt: Math.floor(Date.now() / 1000) + 3600 });
}

function realRecord(): DeviceRecord {
  return deviceRecordSchema.parse({ id: DEVICE, is_placeholder: false, status: 'inventory' });
}

function setup(
  options: {
    leaseMac?: string;
    mode?: ClientBindingMode;
    netplan?: string | null;
    pointer?: ResolveResult | (() => ResolveResult);
    ownAddress?: boolean;
    macOwner?: string | null;
  } = {},
) {
  const deps: ClientBindingDeps = {
    getRaw: vi.fn(async (key) => (options.leaseMac && key === dhcpLease(IP) ? lease(options.leaseMac) : null)),
    resolveDeviceIdByMac: vi.fn(async () => options.macOwner ?? null),
    getNetplan: vi.fn(async () => options.netplan ?? null),
    ...(options.ownAddress ? { isOwnAddress: () => true } : {}),
  };
  const resolveByPointer = vi.fn(async () => {
    const pointer = options.pointer;
    if (typeof pointer === 'function') return pointer();
    return pointer ?? ResolveOutcome.UNKNOWN;
  });
  const check = createChainCallerBinding(deps, resolveByPointer, () => options.mode ?? 'enforce');
  return { check, deps, resolveByPointer };
}

function query(overrides: Partial<NamedChainCallerQuery> = {}): NamedChainCallerQuery {
  return { kind: 'named', route: 'chain', clientIp: IP, mac: MAC, identifiers: { mac: MAC }, ...overrides };
}

function deviceQuery(overrides: Partial<DeviceChainCallerQuery> = {}): DeviceChainCallerQuery {
  return { kind: 'device', route: 'chain', clientIp: IP, deviceId: DEVICE, awaitingFirstBoot: false, ...overrides };
}

describe('createChainCallerBinding', () => {
  it('lets through a caller whose address is leased to the MAC it names', async () => {
    const { check } = setup({ leaseMac: MAC });
    expect(await check(query(), 'job')).toEqual({ bound: true, allowed: true });
  });

  it('refuses in enforce a caller whose address has no lease', async () => {
    const { check } = setup();
    expect(await check(query(), 'job')).toEqual({ bound: false, allowed: false });
    expect(vi.mocked(logWarning)).toHaveBeenCalledWith(
      expect.stringContaining('REFUSED route=chain'),
      expect.anything(),
    );
  });

  it('refuses in enforce a caller whose address is leased to another MAC', async () => {
    const { check } = setup({ leaseMac: OTHER_MAC });
    expect(await check(query(), 'job')).toEqual({ bound: false, allowed: false });
  });

  it('serves in observe and logs WOULD REFUSE for an unbound caller', async () => {
    vi.mocked(logWarning).mockClear();
    const { check } = setup({ mode: 'observe' });
    expect(await check(query({ route: 'chain-unreachable' }), 'job')).toEqual({ bound: false, allowed: true });
    expect(vi.mocked(logWarning)).toHaveBeenCalledWith(
      expect.stringContaining('WOULD REFUSE route=chain-unreachable'),
      expect.anything(),
    );
  });

  it('refuses an own address even when a lease names the MAC', async () => {
    const { check, resolveByPointer } = setup({ leaseMac: MAC, ownAddress: true });
    expect(await check(query(), 'job')).toEqual({ bound: false, allowed: false });
    expect(resolveByPointer).not.toHaveBeenCalled();
  });

  it('binds a caller with no usable MAC through the netplan address of the device its identifiers name', async () => {
    const { check } = setup({ netplan: NETPLAN, pointer: realRecord() });
    const decision = await check(query({ mac: '', identifiers: { serial: 'ABC-123' } }), 'job');
    expect(decision).toEqual({ bound: true, allowed: true });
  });

  it('does not bind a caller to a device whose netplan does not hold its address', async () => {
    const { check } = setup({ netplan: NETPLAN.replace(IP, '192.168.200.99'), pointer: realRecord() });
    const decision = await check(query({ mac: '', identifiers: { serial: 'ABC-123' } }), 'job');
    expect(decision).toEqual({ bound: false, allowed: false });
  });

  it('does not look for another device when the address is leased to a different MAC', async () => {
    const { check, resolveByPointer } = setup({ leaseMac: OTHER_MAC, netplan: NETPLAN, pointer: realRecord() });
    const decision = await check(query({ identifiers: { serial: 'ABC-123' } }), 'job');
    expect(decision).toEqual({ bound: false, allowed: false });
    expect(resolveByPointer).not.toHaveBeenCalled();
  });

  it('binds through the netplan address only when the named MAC belongs to that device', async () => {
    const owned = setup({ netplan: NETPLAN, pointer: realRecord(), macOwner: DEVICE });
    expect(await owned.check(query({ identifiers: { mac: MAC, serial: 'ABC-123' } }), 'job')).toEqual({
      bound: true,
      allowed: true,
    });

    const foreign = setup({ netplan: NETPLAN, pointer: realRecord(), macOwner: 'other-device' });
    expect(await foreign.check(query({ identifiers: { mac: MAC, serial: 'ABC-123' } }), 'job')).toEqual({
      bound: false,
      allowed: false,
    });
  });

  it('binds to the device a route resolved by the lease of the caller or its netplan address', async () => {
    const { deps } = setup({ leaseMac: MAC, netplan: NETPLAN });
    vi.mocked(deps.resolveDeviceIdByMac).mockResolvedValue(DEVICE);
    const leased = createChainCallerBinding(deps, vi.fn(), () => 'enforce');
    expect(await leased(deviceQuery(), 'job')).toEqual({ bound: true, allowed: true });
    expect(await leased(deviceQuery({ deviceId: 'other-device' }), 'job')).toEqual({ bound: false, allowed: false });

    const addressed = setup({ netplan: NETPLAN });
    expect(await addressed.check(deviceQuery(), 'job')).toEqual({ bound: true, allowed: true });
    expect(addressed.resolveByPointer).not.toHaveBeenCalled();
  });

  it('stays unbound when the device lookup throws', async () => {
    const { check } = setup({
      pointer: () => {
        throw new Error('redis down');
      },
    });
    expect(await check(query(), 'job')).toEqual({ bound: false, allowed: false });
  });

  it('accepts a lease on an unclaimed MAC for a device that waits for its first boot', async () => {
    const { check } = setup({ leaseMac: MAC });
    expect(await check(deviceQuery({ awaitingFirstBoot: true }), 'job')).toEqual({ bound: true, allowed: true });
  });

  it('refuses a lease on an unclaimed MAC for a device that is not waiting for its first boot', async () => {
    const { check } = setup({ leaseMac: MAC });
    expect(await check(deviceQuery({ awaitingFirstBoot: false }), 'job')).toEqual({ bound: false, allowed: false });
  });

  it('refuses a first-boot device when the lease MAC belongs to another device', async () => {
    const { deps } = setup({ leaseMac: MAC });
    vi.mocked(deps.resolveDeviceIdByMac).mockResolvedValue('other-device');
    const check = createChainCallerBinding(deps, vi.fn(), () => 'enforce');
    expect(await check(deviceQuery({ awaitingFirstBoot: true }), 'job')).toEqual({ bound: false, allowed: false });
  });

  it('refuses a first-boot device when the address holds no lease', async () => {
    const { check } = setup();
    expect(await check(deviceQuery({ awaitingFirstBoot: true }), 'job')).toEqual({ bound: false, allowed: false });
  });
});

describe('isAwaitingFirstBoot', () => {
  const record = (fields: Record<string, unknown>) => deviceRecordSchema.parse({ id: DEVICE, ...fields });

  it('holds for a device with no installed OS, rescue boot or network config', () => {
    expect(isAwaitingFirstBoot(record({ status: 'planned' }))).toBe(true);
  });

  it('does not hold once the device has any of them', () => {
    expect(isAwaitingFirstBoot(record({ installed_os: 'ubuntu-24.04' }))).toBe(false);
    expect(isAwaitingFirstBoot(record({ rescue_os: 'rescue' }))).toBe(false);
    expect(isAwaitingFirstBoot(record({ netplan: NETPLAN }))).toBe(false);
  });
});
