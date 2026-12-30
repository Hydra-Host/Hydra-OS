import { beforeEach, describe, expect, it, vi } from 'vitest';

import { dhcpLease } from '../../common/redis/hub-wire-keys.js';
import { logWarning } from '../../logger/logger.service.js';
import type { DeviceRecord } from '../device-record.schema.js';
import {
  decideTokenBearing,
  describeBootIntentMode,
  resolveBootIntentMode,
  type TokenBearingDeps,
  type TokenBearingModes,
  type TokenBearingQuery,
} from '../token-bearing-guard.js';

vi.mock('../../logger/logger.service.js', () => ({ logWarning: vi.fn(async () => undefined) }));

const NOW = Date.now();
const IP = '192.168.200.10';
const MAC = '52:54:00:da:02:01';
const DEV = '00000000-0000-0000-0000-000000000001';
const ENFORCE: TokenBearingModes = { binding: 'enforce', bootIntent: 'enforce' };
const REPORT: TokenBearingModes = { binding: 'enforce', bootIntent: 'observe' };

const liveIntent = { kind: 'provision' as const, plan_id: 'plan-1', not_after: new Date(NOW + 3_600_000).toISOString() };

function lease(mac = MAC): string {
  return JSON.stringify({ ip: IP, mac, hostname: null, expiresAt: Math.floor(NOW / 1000) + 600 });
}

function record(overrides: Partial<DeviceRecord> = {}): DeviceRecord {
  return {
    id: DEV,
    is_placeholder: false,
    platform_tags: [],
    purge_ttys: false,
    is_vpc: false,
    bootIntent: liveIntent,
    ...overrides,
  };
}

function deps(overrides: Partial<TokenBearingDeps> = {}): TokenBearingDeps {
  return {
    getRaw: vi.fn(async (key: string) => (key === dhcpLease(IP) ? lease() : null)),
    resolveDeviceIdByMac: vi.fn(async () => DEV),
    getNetplan: vi.fn(async () => null),
    getDeviceRecord: vi.fn(async () => record()),
    nowMs: () => NOW,
    ...overrides,
  };
}

function query(overrides: Partial<TokenBearingQuery> = {}): TokenBearingQuery {
  return { route: 'initrd', clientIp: IP, deviceId: DEV, mac: null, subject: 'build.img', ...overrides };
}

function loggedLines(prefix: string): string[] {
  return vi
    .mocked(logWarning)
    .mock.calls.map(([message]) => message)
    .filter((message) => message.startsWith(prefix));
}

describe('decideTokenBearing', () => {
  beforeEach(() => {
    vi.mocked(logWarning).mockClear();
  });

  it('gives a MAC request the discovery grant only', async () => {
    const d = deps();
    const result = await decideTokenBearing(d, query({ deviceId: null, mac: MAC }), ENFORCE, 'job');
    expect(result).toEqual({ serve: true, grants: 'discovery', planId: null });
    expect(d.getDeviceRecord).not.toHaveBeenCalled();
  });

  it('refuses a MAC request from an address with a lease for another MAC', async () => {
    const d = deps({ getRaw: vi.fn(async () => lease('aa:bb:cc:dd:ee:ff')) });
    const result = await decideTokenBearing(d, query({ deviceId: null, mac: MAC }), ENFORCE, 'job');
    expect(result).toEqual({ serve: false, reason: 'unbound' });
  });

  it('gives a device grant with a record, a live intent and a lease match', async () => {
    const result = await decideTokenBearing(deps(), query(), ENFORCE, 'job');
    expect(result).toEqual({ serve: true, grants: 'device', planId: 'plan-1' });
  });

  it.each([ENFORCE, REPORT])('refuses a device request with no record in %o', async (modes) => {
    const d = deps({ getDeviceRecord: vi.fn(async () => null) });
    expect(await decideTokenBearing(d, query(), modes, 'job')).toEqual({ serve: false, reason: 'no-record' });
    expect(vi.mocked(logWarning)).toHaveBeenCalledWith(
      expect.stringMatching(/boot-intent REFUSED .*reason=no-record/),
      expect.anything(),
    );
  });

  it('refuses a device request for a placeholder record', async () => {
    const d = deps({ getDeviceRecord: vi.fn(async () => record({ is_placeholder: true })) });
    expect(await decideTokenBearing(d, query(), ENFORCE, 'job')).toEqual({ serve: false, reason: 'no-record' });
    expect(vi.mocked(logWarning)).toHaveBeenCalledWith(
      expect.stringMatching(/boot-intent REFUSED .*reason=no-record/),
      expect.anything(),
    );
  });

  it('refuses in enforce when the hub publishes null', async () => {
    const d = deps({ getDeviceRecord: vi.fn(async () => record({ bootIntent: null })) });
    expect(await decideTokenBearing(d, query(), ENFORCE, 'job')).toEqual({ serve: false, reason: 'no-intent' });
  });

  it('refuses in enforce when the intent is past not_after', async () => {
    const expired = { ...liveIntent, not_after: new Date(NOW - 1).toISOString() };
    const d = deps({ getDeviceRecord: vi.fn(async () => record({ bootIntent: expired })) });
    expect(await decideTokenBearing(d, query(), ENFORCE, 'job')).toEqual({ serve: false, reason: 'intent-expired' });
  });

  it('serves and reports when the hub publishes null', async () => {
    const d = deps({ getDeviceRecord: vi.fn(async () => record({ bootIntent: null })) });
    expect(await decideTokenBearing(d, query(), REPORT, 'job')).toEqual({
      serve: true,
      grants: 'device',
      planId: null,
    });
    const lines = loggedLines('boot-intent');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^boot-intent WOULD REFUSE route=initrd subject=\S+ reason=no-intent mode=observe$/);
  });

  it('treats an absent field as no data in enforce', async () => {
    const d = deps({ getDeviceRecord: vi.fn(async () => record({ bootIntent: undefined })) });
    expect(await decideTokenBearing(d, query(), ENFORCE, 'job')).toEqual({
      serve: true,
      grants: 'device',
      planId: null,
    });
    const lines = loggedLines('boot-intent');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^boot-intent no-data route=initrd/);
  });

  it('refuses an unbound device request before it reads the record', async () => {
    const d = deps({ getRaw: vi.fn(async () => null) });
    expect(await decideTokenBearing(d, query(), ENFORCE, 'job')).toEqual({ serve: false, reason: 'unbound' });
    expect(d.getDeviceRecord).not.toHaveBeenCalled();
  });

  it('serves an unbound request only when binding is observe', async () => {
    const d = deps({ getRaw: vi.fn(async () => null) });
    const modes: TokenBearingModes = { binding: 'observe', bootIntent: 'observe' };
    const result = await decideTokenBearing(d, query({ deviceId: null, mac: MAC }), modes, 'job');
    expect(result).toEqual({ serve: true, grants: 'discovery', planId: null });
  });

  it('refuses a request that names no device', async () => {
    const result = await decideTokenBearing(deps(), query({ deviceId: null, mac: null }), ENFORCE, 'job');
    expect(result).toEqual({ serve: false, reason: 'unknown-subject' });
  });

  it('defaults the boot intent mode to enforce', () => {
    expect(resolveBootIntentMode({})).toBe('enforce');
    expect(resolveBootIntentMode({ HYDRAOS_BOOT_INTENT_MODE: 'observe' })).toBe('observe');
    expect(resolveBootIntentMode({ HYDRAOS_BOOT_INTENT_MODE: 'off' })).toBe('enforce');
    expect(describeBootIntentMode('enforce')).toBeNull();
    expect(describeBootIntentMode('observe')).toMatch(/then set HYDRAOS_BOOT_INTENT_MODE to 'enforce'\.$/);
  });

  it.each(['other-device', null])('ignores the MAC of the caller when the request names a device (%s)', async (resolved) => {
    const d = deps({ resolveDeviceIdByMac: vi.fn(async () => resolved) });
    const result = await decideTokenBearing(d, query({ deviceId: DEV, mac: MAC }), ENFORCE, 'job');
    expect(result).toEqual({ serve: false, reason: 'unbound' });
    expect(d.getDeviceRecord).not.toHaveBeenCalled();
  });
});
