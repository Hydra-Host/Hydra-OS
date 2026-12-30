// Proves a zone controller the hub put in maintenance gives up leadership without deleting the key, and never claims.
import { ZCTRL_MAINTENANCE_KEY } from '@repo/hub-zctrl-protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ContextLogger } from '../../logger/logger.service';
import { resetRegistryHashesForTests } from '../../zctrl-network/registry-hashes';
import { buildLeaderConfig } from '../leader-election.config';
import { type LeaderCache, LeaderElectionService } from '../leader-election.service';

const atom = (instanceIds: string[]) =>
  JSON.stringify({ status: 'ok', value: { instanceIds }, written_at: 1, request_id: null });

function build(maintenance: () => string | null) {
  const cache = {
    setNx: vi.fn().mockResolvedValue(true),
    renewIfOwner: vi.fn().mockResolvedValue(true),
    deleteIfOwner: vi.fn().mockResolvedValue(true),
    get: vi.fn(async (key: string) => (key === ZCTRL_MAINTENANCE_KEY ? maintenance() : null)),
    hset: vi.fn().mockResolvedValue(1),
    hgetall: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue(0),
    scan: vi.fn().mockResolvedValue([]),
  } satisfies LeaderCache;
  const service = new LeaderElectionService(
    cache,
    { enumerate: async () => [] },
    () => ({ brokkrWorkerVersion: '0.0.0-test', brokkrLiveVersion: '0.0.0-live' }),
    new ContextLogger(),
    buildLeaderConfig({ BRIDGE_HOSTNAME: 'zctrl-a' }),
  );
  return { service, cache };
}

describe('LeaderElectionService in maintenance', () => {
  beforeEach(() => resetRegistryHashesForTests());

  it('gives up leadership on the next tick and leaves the key to expire, so the VIP is released first', async () => {
    let value: string | null = null;
    const { service, cache } = build(() => value);
    await service.heartbeat();
    expect(service.isLeader).toBe(true);

    value = atom(['zctrl-a']);
    await service.refreshMaintenance();
    await service.heartbeat();

    expect(service.isLeader).toBe(false);
    expect(cache.deleteIfOwner).not.toHaveBeenCalled();
    expect(cache.renewIfOwner).not.toHaveBeenCalled();
  });

  it('claims no leadership while in maintenance, by tick or by vacant claim', async () => {
    const { service, cache } = build(() => atom(['zctrl-a']));
    await service.refreshMaintenance();

    await service.heartbeat();
    await expect(service.tryClaimLeadershipIfVacant()).resolves.toBe(false);

    expect(service.isLeader).toBe(false);
    expect(cache.setNx).not.toHaveBeenCalled();
    expect(cache.hset).toHaveBeenCalledTimes(1);
  });

  it('stays in service when only a peer is in maintenance, and returns to service when the atom is cleared', async () => {
    let value: string | null = atom(['zctrl-b']);
    const { service } = build(() => value);
    await service.refreshMaintenance();
    expect(service.inMaintenance).toBe(false);
    expect([...service.maintenanceIds]).toEqual(['zctrl-b']);

    value = atom(['zctrl-a']);
    await service.refreshMaintenance();
    expect(service.inMaintenance).toBe(true);

    value = null;
    await service.refreshMaintenance();
    await service.heartbeat();
    expect(service.isLeader).toBe(true);
  });

  it('claims no leadership at start when it restarts while in maintenance', async () => {
    const { service, cache } = build(() => atom(['zctrl-a']));

    await service.start();

    expect(service.isLeader).toBe(false);
    expect(cache.setNx).not.toHaveBeenCalled();
  });

  it('treats an unreadable atom as no maintenance and keeps the last set when the read fails', async () => {
    let value: string | null = atom(['zctrl-a']);
    const { service, cache } = build(() => value);
    await service.refreshMaintenance();

    cache.get.mockRejectedValueOnce(new Error('redis down'));
    await expect(service.refreshMaintenance()).rejects.toThrow('redis down');
    expect(service.inMaintenance).toBe(true);

    value = '{not json';
    await service.refreshMaintenance();
    expect(service.inMaintenance).toBe(false);
  });
});
