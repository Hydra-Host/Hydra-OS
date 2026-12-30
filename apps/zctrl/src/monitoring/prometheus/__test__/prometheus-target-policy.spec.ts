// Proves ZoneDeviceTargetPolicy admits only addresses published in device telemetry atoms, over a stub cache and clock.
import { describe, expect, it, vi } from 'vitest';

import type { ActiveDevicesCache } from '../../common/active-devices.service';
import { PrometheusTargetsUnavailableError, ZoneDeviceTargetPolicy } from '../prometheus-target-policy';

type Atoms = Record<string, Record<string, unknown>>;

function stubCache(atoms: Atoms) {
  const scan = vi.fn(async () => Object.keys(atoms).map((id) => `device:${id}:telemetry`));
  const get = vi.fn(async (key: string) => {
    const id = key.split(':')[1];
    return id in atoms ? JSON.stringify(atoms[id]) : null;
  });
  const cache: ActiveDevicesCache = { scan, get };
  return { cache, scan, get, atoms };
}

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const ATOMS: Atoms = {
  '1': { bmc_ip: '10.1.0.5', private_ip: '10.2.0.5', public_ip: '203.0.113.5' },
  '2': { bmc_ip: '10.1.0.6', private_ip: '10.2.0.6', public_ip: null },
};

describe('ZoneDeviceTargetPolicy', () => {
  it.each(['10.1.0.5', '10.2.0.5', '203.0.113.5', '10.1.0.6'])('allows the published device address %s', async (ip) => {
    const { cache } = stubCache(ATOMS);
    const policy = new ZoneDeviceTargetPolicy(() => cache, clock().now);
    await expect(policy.isAllowed(ip, 'job')).resolves.toBe(true);
  });

  it.each(['10.9.9.9', '127.0.0.1', '010.1.0.5', '10.1.0.05', '10.1.0.5 ', ''])('refuses %j', async (ip) => {
    const { cache } = stubCache(ATOMS);
    const policy = new ZoneDeviceTargetPolicy(() => cache, clock().now);
    await expect(policy.isAllowed(ip, 'job')).resolves.toBe(false);
  });

  it('uses the cached set for an address it holds and refreshes it in the background after 5 minutes', async () => {
    const { cache, scan } = stubCache(ATOMS);
    const c = clock();
    const policy = new ZoneDeviceTargetPolicy(() => cache, c.now);
    await policy.isAllowed('10.1.0.5', 'job');
    c.advance(299_000);
    await expect(policy.isAllowed('10.2.0.5', 'job')).resolves.toBe(true);
    expect(scan).toHaveBeenCalledTimes(1);
    c.advance(2_000);
    await expect(policy.isAllowed('10.2.0.5', 'job')).resolves.toBe(true);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('answers a held address from the old set without waiting for the background refresh', async () => {
    const stub = stubCache({ ...ATOMS });
    const c = clock();
    const policy = new ZoneDeviceTargetPolicy(() => stub.cache, c.now);
    await policy.isAllowed('10.1.0.5', 'job');
    let release: () => void = () => undefined;
    stub.scan.mockImplementationOnce(
      () => new Promise<string[]>((resolve) => (release = () => resolve(['device:1:telemetry']))),
    );
    c.advance(301_000);
    await expect(policy.isAllowed('10.1.0.6', 'job')).resolves.toBe(true);
    release();
  });

  it('drops a device that left once the refresh has run', async () => {
    const stub = stubCache({ ...ATOMS });
    const c = clock();
    const policy = new ZoneDeviceTargetPolicy(() => stub.cache, c.now);
    await expect(policy.isAllowed('10.1.0.6', 'job')).resolves.toBe(true);
    delete stub.atoms['2'];
    c.advance(301_000);
    await expect(policy.isAllowed('10.9.9.9', 'job')).resolves.toBe(false);
    await expect(policy.isAllowed('10.1.0.6', 'job')).resolves.toBe(false);
    expect(stub.scan).toHaveBeenCalledTimes(2);
  });

  it('rescans on a miss at most once per minute and then accepts a new device', async () => {
    const stub = stubCache({ ...ATOMS });
    const c = clock();
    const policy = new ZoneDeviceTargetPolicy(() => stub.cache, c.now);
    await policy.isAllowed('10.1.0.5', 'job');
    stub.atoms['3'] = { bmc_ip: '10.1.0.7' };

    c.advance(30_000);
    await expect(policy.isAllowed('10.1.0.7', 'job')).resolves.toBe(false);
    await expect(policy.isAllowed('10.9.9.9', 'job')).resolves.toBe(false);
    expect(stub.scan).toHaveBeenCalledTimes(1);

    c.advance(31_000);
    await expect(policy.isAllowed('10.1.0.7', 'job')).resolves.toBe(true);
    expect(stub.scan).toHaveBeenCalledTimes(2);

    await expect(policy.isAllowed('10.9.9.9', 'job')).resolves.toBe(false);
    expect(stub.scan).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight scan between concurrent callers', async () => {
    const stub = stubCache(ATOMS);
    const policy = new ZoneDeviceTargetPolicy(() => stub.cache, clock().now);
    const results = await Promise.all([
      policy.isAllowed('10.1.0.5', 'a'),
      policy.isAllowed('10.2.0.6', 'b'),
      policy.isAllowed('10.9.9.9', 'c'),
    ]);
    expect(results).toEqual([true, true, false]);
    expect(stub.scan).toHaveBeenCalledTimes(1);
  });

  it('makes a miss wait for a scan that is already running instead of refusing at once', async () => {
    const stub = stubCache({ ...ATOMS });
    const c = clock();
    const policy = new ZoneDeviceTargetPolicy(() => stub.cache, c.now);
    await policy.isAllowed('10.1.0.5', 'job');
    stub.atoms['3'] = { bmc_ip: '10.1.0.7' };
    c.advance(61_000);
    const first = policy.isAllowed('10.1.0.7', 'a');
    const second = policy.isAllowed('10.1.0.7', 'b');
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(stub.scan).toHaveBeenCalledTimes(2);
  });

  it('keeps the last good set when a rescan fails', async () => {
    const stub = stubCache({ ...ATOMS });
    const c = clock();
    const policy = new ZoneDeviceTargetPolicy(() => stub.cache, c.now);
    await policy.isAllowed('10.1.0.5', 'job');
    stub.atoms['3'] = { bmc_ip: '10.1.0.7' };
    stub.scan.mockRejectedValueOnce(new Error('redis down'));
    c.advance(301_000);
    await expect(policy.isAllowed('10.1.0.5', 'job')).resolves.toBe(true);
    await settled();
    expect(stub.scan).toHaveBeenCalledTimes(2);
    await expect(policy.isAllowed('10.1.0.5', 'job')).resolves.toBe(true);
    await expect(policy.isAllowed('10.2.0.6', 'job')).resolves.toBe(true);
    await expect(policy.isAllowed('10.1.0.7', 'job')).resolves.toBe(false);
    await expect(policy.isAllowed('10.9.9.9', 'job')).resolves.toBe(false);
  });

  it('keeps the last good set when a device read fails during a rescan', async () => {
    const stub = stubCache({ ...ATOMS });
    const c = clock();
    const policy = new ZoneDeviceTargetPolicy(() => stub.cache, c.now);
    await policy.isAllowed('10.1.0.5', 'job');
    stub.atoms['3'] = { bmc_ip: '10.1.0.7' };
    stub.get.mockRejectedValueOnce(new Error('redis down'));
    c.advance(301_000);
    await expect(policy.isAllowed('10.2.0.6', 'job')).resolves.toBe(true);
    await settled();
    expect(stub.scan).toHaveBeenCalledTimes(2);
    await expect(policy.isAllowed('10.1.0.5', 'job')).resolves.toBe(true);
    await expect(policy.isAllowed('10.2.0.6', 'job')).resolves.toBe(true);
    await expect(policy.isAllowed('10.1.0.7', 'job')).resolves.toBe(false);
  });

  it('reports the address list as unavailable when the first scan fails, then recovers after the retry interval', async () => {
    const stub = stubCache(ATOMS);
    stub.scan.mockRejectedValueOnce(new Error('redis down'));
    const c = clock();
    const policy = new ZoneDeviceTargetPolicy(() => stub.cache, c.now);
    await expect(policy.isAllowed('10.1.0.5', 'job')).rejects.toBeInstanceOf(PrometheusTargetsUnavailableError);
    await expect(policy.isAllowed('10.1.0.5', 'job')).rejects.toBeInstanceOf(PrometheusTargetsUnavailableError);
    expect(stub.scan).toHaveBeenCalledTimes(1);
    c.advance(61_000);
    await expect(policy.isAllowed('10.1.0.5', 'job')).resolves.toBe(true);
  });

  it('reports the address list as unavailable when the cache is not bound yet', async () => {
    const policy = new ZoneDeviceTargetPolicy(() => {
      throw new Error('not bound');
    }, clock().now);
    await expect(policy.isAllowed('10.1.0.5', 'job')).rejects.toBeInstanceOf(PrometheusTargetsUnavailableError);
  });
});
