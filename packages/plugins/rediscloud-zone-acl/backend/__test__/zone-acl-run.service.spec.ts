import 'reflect-metadata';

import {
  getPluginConfigToken,
  PLUGIN_PRISMA_CLIENT,
  PLUGIN_REDIS_CLIENT,
  PLUGIN_REQUEST_CONTEXT,
  type PluginRedisClient,
} from '@hydrahost/plugin-sdk';
import { createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ReconcileResult } from '../../schemas';
import { ZoneAclLedgerRepository } from '../zone-acl-ledger.repository';
import { ZoneAclProvisionerService } from '../zone-acl-provisioner.service';
import { ReconcileStoppedError, ZoneAclReconciler } from '../zone-acl-reconciler.service';
import { ZoneAclRunService } from '../zone-acl-run.service';

const CONFIG_TOKEN = getPluginConfigToken('rediscloud-zone-acl');

const RUN_LOCK = 'run-lock:zone-acl';
const RUN_STATE = 'run-state:zone-acl';
const LAST_RUN = 'last-run:zone-acl';
const CANCEL = 'cancel:zone-acl';
const CRON_TICK_LOCK = 'cron-lock:zone-acl-reconcile';
const RUN_LOCK_TTL = 15 * 60;
const HEARTBEAT_MS = 5 * 60 * 1000;
const CANCEL_POLL_MS = 5_000;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function makeResult(overrides: Partial<ReconcileResult> = {}): ReconcileResult {
  return {
    createdZoneIds: [],
    adoptedZoneIds: [],
    deactivatedZoneIds: [],
    ruleUpdatedZoneIds: [],
    mode: 'apply',
    errors: [],
    drift: [],
    ...overrides,
  };
}

function makeRedis(): PluginRedisClient & { store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      store.set(key, value);
    },
    setIfAbsent: async (key, value) => {
      if (store.has(key)) return false;
      store.set(key, value);
      return true;
    },
    del: async (key) => {
      store.delete(key);
    },
    extendIfValue: async (key, value) => store.get(key) === value,
    deleteIfValue: async (key, value) => {
      if (store.get(key) !== value) return false;
      store.delete(key);
      return true;
    },
    expire: async (key) => store.has(key),
  };
}

interface ZoneRow {
  id: string;
  name: string;
  uuidSuffix: string | null;
  _count: { devices: number };
}

async function makeService(
  opts: {
    reconcile?: ReturnType<typeof vi.fn>;
    redis?: PluginRedisClient & { store: Map<string, string> };
    zone?: { deletedAt: Date | null } | null;
    zones?: ZoneRow[];
    ledger?: unknown[];
    databaseStatus?: ReturnType<typeof vi.fn>;
  } = {},
) {
  const reconcile = opts.reconcile ?? vi.fn().mockResolvedValue(makeResult());
  const redis = opts.redis ?? makeRedis();
  const zone = opts.zone === undefined ? { deletedAt: null } : opts.zone;
  const zones = opts.zones ?? [];
  const ledger = opts.ledger ?? [];
  const databaseStatus = opts.databaseStatus ?? vi.fn().mockResolvedValue('active');

  const db = {
    zone: {
      findUnique: vi.fn().mockResolvedValue(zone),
      findMany: vi.fn().mockResolvedValue(zones),
    },
  };
  const ctx = createTestRequestContext({ email: 'op@brokkr.local', isInstanceOperator: true });

  const moduleRef = await Test.createTestingModule({
    providers: [
      ZoneAclRunService,
      { provide: PLUGIN_PRISMA_CLIENT, useValue: db },
      { provide: ZoneAclReconciler, useValue: { reconcile } },
      { provide: ZoneAclProvisionerService, useValue: { databaseStatus } },
      { provide: ZoneAclLedgerRepository, useValue: { listAll: vi.fn().mockResolvedValue(ledger) } },
      {
        provide: CONFIG_TOKEN,
        useValue: {
          apiKey: 'key',
          apiSecret: 'secret',
          apiBaseUrl: 'https://api.redislabs.com/v1',
          subscriptionName: 'pro-prod',
          databaseName: 'hydraos-prod',
          kek: 'a'.repeat(64),
          mode: 'apply',
        },
      },
      { provide: PLUGIN_REQUEST_CONTEXT, useValue: ctx },
      { provide: PLUGIN_REDIS_CLIENT, useValue: redis },
    ],
  }).compile();

  return { service: moduleRef.get(ZoneAclRunService), db, redis, reconcile, databaseStatus };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('ZoneAclRunService.startZone', () => {
  it('starts a background run under the run lock and records it when done', async () => {
    const reconcile = vi.fn().mockResolvedValue(makeResult({ createdZoneIds: ['z1'] }));
    const { service, redis } = await makeService({ reconcile });

    const { run } = await service.startZone('z1');

    expect(run).toMatchObject({ trigger: 'manual', zoneId: 'z1', startedBy: 'op@brokkr.local', phase: 'provision' });
    expect(redis.store.has(RUN_LOCK)).toBe(true);
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));

    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ zoneId: 'z1' }));
    expect(redis.store.has(RUN_STATE)).toBe(false);
    const lastRun = JSON.parse(redis.store.get(LAST_RUN) ?? '{}');
    expect(lastRun).toMatchObject({
      trigger: 'manual',
      zoneId: 'z1',
      failure: null,
      result: { createdZoneIds: ['z1'] },
    });
  });

  it('logs each drift finding of a finished run as a warning', async () => {
    const reconcile = vi.fn().mockResolvedValue(makeResult({ drift: [{ zoneId: 'z1', kind: 'active_without_user' }] }));
    const { service, redis } = await makeService({ reconcile });
    const warn = vi.spyOn(service['logger'], 'warn');
    const log = vi.spyOn(service['logger'], 'log');

    await service.startZone('z1');
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));

    expect(warn).toHaveBeenCalledWith('RedisCloud zone-ACL drift zone z1: active_without_user');
    expect(log).toHaveBeenCalledWith(expect.stringContaining('drift=1'));
  });

  it('logs how many outdated rules a finished run rewrote', async () => {
    const reconcile = vi.fn().mockResolvedValue(makeResult({ ruleUpdatedZoneIds: ['z1', 'z2'] }));
    const { service, redis } = await makeService({ reconcile });
    const log = vi.spyOn(service['logger'], 'log');

    await service.startZone('z1');
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));

    expect(log).toHaveBeenCalledWith(expect.stringContaining('rulesUpdated=2'));
  });

  it('passes the authenticated operator as the actor so the run can write the zone secret', async () => {
    const reconcile = vi.fn().mockResolvedValue(makeResult());
    const { service } = await makeService({ reconcile });

    await service.startZone('z1');

    expect(reconcile).toHaveBeenCalledWith(
      expect.objectContaining({ actor: { userId: expect.any(String), email: 'op@brokkr.local' } }),
    );
  });

  it('answers 404 for an unknown or deleted zone without taking the lock', async () => {
    const missing = await makeService({ zone: null });
    await expect(missing.service.startZone('z9')).rejects.toBeInstanceOf(NotFoundException);
    expect(missing.redis.store.has(RUN_LOCK)).toBe(false);

    const deleted = await makeService({ zone: { deletedAt: new Date() } });
    await expect(deleted.service.startZone('z9')).rejects.toBeInstanceOf(NotFoundException);
    expect(deleted.redis.store.has(RUN_LOCK)).toBe(false);
  });

  it('409s a second provision call while one is already in progress', async () => {
    const gate = deferred();
    const reconcile = vi.fn(async () => {
      await gate.promise;
      return makeResult();
    });
    const { service, redis } = await makeService({ reconcile });

    await service.startZone('z1');

    await expect(service.startZone('z1')).rejects.toBeInstanceOf(ConflictException);
    expect(reconcile).toHaveBeenCalledTimes(1);

    gate.resolve();
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));
  });

  it('heartbeats the lock and run state while a zone is slow', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const gate = deferred();
    const reconcile = vi.fn(async () => {
      await gate.promise;
      return makeResult();
    });
    const { service, redis } = await makeService({ reconcile });
    const extendIfValue = vi.spyOn(redis, 'extendIfValue');
    const expire = vi.spyOn(redis, 'expire');

    await service.startZone('z1');
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);

    expect(extendIfValue).toHaveBeenCalledWith(RUN_LOCK, expect.any(String), RUN_LOCK_TTL);
    expect(expire).toHaveBeenCalledWith(RUN_STATE, RUN_LOCK_TTL);

    gate.resolve();
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));
  });

  it('aborts the run once the lock is lost, keeps its partial result, and leaves a later run state alone', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let signal: AbortSignal | undefined;
    const reconcile = vi.fn(
      (options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          signal = options.signal;
          options.signal.addEventListener('abort', () => {
            const reason: unknown = options.signal.reason;
            reject(
              new ReconcileStoppedError(
                reason instanceof Error ? reason.message : 'aborted',
                makeResult({ createdZoneIds: ['z1'] }),
              ),
            );
          });
        }),
    );
    const { service, redis } = await makeService({ reconcile });
    vi.spyOn(redis, 'extendIfValue').mockResolvedValue(false);

    await service.startZone('z1');
    await vi.advanceTimersByTimeAsync(HEARTBEAT_MS);
    redis.store.set(RUN_STATE, 'next-run');
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));

    expect(signal?.reason).toEqual(new Error('RedisCloud zone-ACL run lost its lock'));
    expect(JSON.parse(redis.store.get(LAST_RUN) ?? '{}')).toMatchObject({
      failure: 'RedisCloud zone-ACL run lost its lock',
      result: { createdZoneIds: ['z1'] },
    });
    // the lock was lost, so this run no longer owns the run-state key and must not clobber it
    expect(redis.store.get(RUN_STATE)).toBe('next-run');
  });

  it('publishes progress as the run advances', async () => {
    const reconcile = vi.fn(async (options: { onProgress: (p: unknown) => Promise<void> }) => {
      await options.onProgress({ phase: 'teardown', done: 3, total: 9 });
      return makeResult();
    });
    const { service, redis } = await makeService({ reconcile });
    const set = vi.spyOn(redis, 'set');

    await service.startZone('z1');
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));

    const progressWrite = set.mock.calls.find(
      ([key, value]) => key === RUN_STATE && JSON.parse(value).phase === 'teardown',
    );
    expect(JSON.parse(progressWrite?.[1] ?? '{}')).toMatchObject({ phase: 'teardown', done: 3, total: 9 });
  });

  it('records a run that stopped early and still releases the lock', async () => {
    const reconcile = vi.fn().mockRejectedValue(new Error('database unreachable'));
    const { service, redis } = await makeService({ reconcile });

    await service.startZone('z1');
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));

    expect(JSON.parse(redis.store.get(LAST_RUN) ?? '{}')).toMatchObject({ failure: 'database unreachable' });
  });
});

describe('ZoneAclRunService.cancel', () => {
  it('flags the run in progress for cancellation', async () => {
    const run = {
      trigger: 'manual',
      zoneId: 'z1',
      startedAt: '2026-11-13T00:48:33.894Z',
      startedBy: 'op@brokkr.local',
      phase: 'provision',
      done: 0,
      total: 1,
    };
    const redis = makeRedis();
    redis.store.set(RUN_STATE, JSON.stringify(run));
    const { service } = await makeService({ redis });

    await expect(service.cancel()).resolves.toEqual({
      message: 'Cancellation requested. It stops at the next zone boundary, never mid-request.',
    });

    expect(JSON.parse(redis.store.get(CANCEL) ?? '{}')).toEqual({
      startedAt: run.startedAt,
      requestedBy: 'op@brokkr.local',
    });
  });

  it('answers 404 when no run is in progress', async () => {
    const { service, redis } = await makeService();

    await expect(service.cancel()).rejects.toBeInstanceOf(NotFoundException);
    expect(redis.store.has(CANCEL)).toBe(false);
  });

  it('aborts the run it was asked to stop between zones and keeps what it finished', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const reconcile = vi.fn(
      (options: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          // the reconciler itself only observes the signal at the next zone boundary or while
          // waiting for the database to go active — never mid an individual RedisCloud request.
          options.signal.addEventListener('abort', () => {
            const reason: unknown = options.signal.reason;
            reject(
              new ReconcileStoppedError(
                reason instanceof Error ? reason.message : 'aborted',
                makeResult({ createdZoneIds: ['z1'] }),
              ),
            );
          });
        }),
    );
    const { service, redis } = await makeService({ reconcile });

    await service.startZone('z1');
    await service.cancel();
    await vi.advanceTimersByTimeAsync(CANCEL_POLL_MS);
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));

    expect(JSON.parse(redis.store.get(LAST_RUN) ?? '{}')).toMatchObject({
      failure: 'RedisCloud zone-ACL run cancelled by op@brokkr.local',
      result: { createdZoneIds: ['z1'] },
    });
    expect(redis.store.has(CANCEL)).toBe(false);
    expect(redis.store.has(RUN_STATE)).toBe(false);
  });

  it('ignores a cancel request left over from an earlier run', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const gate = deferred();
    let signal: AbortSignal | undefined;
    const reconcile = vi.fn(async (options: { signal: AbortSignal }) => {
      signal = options.signal;
      await gate.promise;
      return makeResult();
    });
    const { service, redis } = await makeService({ reconcile });

    await service.startZone('z1');
    redis.store.set(CANCEL, JSON.stringify({ startedAt: '2026-11-12T00:00:00.000Z', requestedBy: 'op@brokkr.local' }));
    await vi.advanceTimersByTimeAsync(CANCEL_POLL_MS * 2);

    expect(signal?.aborted).toBe(false);
    gate.resolve();
    await vi.waitFor(() => expect(redis.store.has(RUN_LOCK)).toBe(false));
    expect(JSON.parse(redis.store.get(LAST_RUN) ?? '{}')).toMatchObject({ failure: null });
  });
});

describe('ZoneAclRunService.scheduledReconcile', () => {
  it('holds the tick lock for 22 hours, below even a daylight-saving day', async () => {
    const { service, redis } = await makeService();
    const setIfAbsent = vi.spyOn(redis, 'setIfAbsent');

    await service.scheduledReconcile();

    expect(setIfAbsent).toHaveBeenNthCalledWith(1, CRON_TICK_LOCK, '1', 79_200);
  });

  it('skips when another replica already took the nightly tick lock', async () => {
    const redis = makeRedis();
    redis.store.set(CRON_TICK_LOCK, '1');
    const { service, reconcile } = await makeService({ redis });

    await service.scheduledReconcile();

    expect(reconcile).not.toHaveBeenCalled();
  });

  it('skips while a manual run is in progress, and logs instead of erroring', async () => {
    const redis = makeRedis();
    redis.store.set(RUN_LOCK, 'manual-token');
    const { service, reconcile } = await makeService({ redis });

    await expect(service.scheduledReconcile()).resolves.toBeUndefined();

    expect(reconcile).not.toHaveBeenCalled();
  });

  it('runs over every zone and records the scheduled trigger with no operator', async () => {
    const reconcile = vi
      .fn()
      .mockResolvedValue(makeResult({ errors: [{ zoneId: 'z1', message: 'DATABASE_NOT_ACTIVE' }] }));
    const { service, redis } = await makeService({ reconcile });

    await service.scheduledReconcile();

    expect(reconcile).toHaveBeenCalledWith(expect.objectContaining({ zoneId: undefined }));
    expect(JSON.parse(redis.store.get(LAST_RUN) ?? '{}')).toMatchObject({
      trigger: 'scheduled',
      zoneId: null,
      startedBy: null,
    });
  });

  it('passes no actor, so the run writes no zone secret (no authenticated operator to attribute it to)', async () => {
    const reconcile = vi.fn().mockResolvedValue(makeResult());
    const { service } = await makeService({ reconcile });

    await service.scheduledReconcile();

    const call = reconcile.mock.calls[0]?.[0];
    if (!call) throw new Error('expected reconcile to receive its options');
    expect(call.actor).toBeUndefined();
  });

  it('swallows a redis failure so the cron stays fail-soft', async () => {
    const { service, redis, reconcile } = await makeService();
    vi.spyOn(redis, 'setIfAbsent').mockRejectedValueOnce(new Error('redis unreachable'));

    await expect(service.scheduledReconcile()).resolves.toBeUndefined();
    expect(reconcile).not.toHaveBeenCalled();
  });
});

describe('ZoneAclRunService.status', () => {
  it('reports the database status, the running run, and the last run', async () => {
    const redis = makeRedis();
    const run = {
      trigger: 'manual',
      zoneId: 'z1',
      startedAt: '2026-11-12T22:00:00.000Z',
      startedBy: 'op@brokkr.local',
      phase: 'teardown',
      done: 4,
      total: 10,
    };
    redis.store.set(RUN_STATE, JSON.stringify(run));
    redis.store.set(
      LAST_RUN,
      JSON.stringify({
        trigger: 'scheduled',
        zoneId: null,
        startedAt: '2026-11-12T00:00:00.000Z',
        finishedAt: '2026-11-12T00:10:00.000Z',
        startedBy: null,
        failure: null,
        result: makeResult(),
      }),
    );
    const databaseStatus = vi.fn().mockResolvedValue('active-change-pending');
    const { service } = await makeService({ redis, databaseStatus });

    const status = await service.status();

    expect(status).toMatchObject({
      configured: true,
      subscriptionName: 'pro-prod',
      databaseName: 'hydraos-prod',
      databaseStatus: 'active-change-pending',
      databaseStatusError: null,
      running: run,
      cancelRequestedBy: null,
      lastRun: { trigger: 'scheduled' },
    });
  });

  it('reports who asked the running run to stop', async () => {
    const redis = makeRedis();
    const run = {
      trigger: 'manual',
      zoneId: 'z1',
      startedAt: '2026-11-12T22:00:00.000Z',
      startedBy: 'op@brokkr.local',
      phase: 'provision',
      done: 1,
      total: 10,
    };
    redis.store.set(RUN_STATE, JSON.stringify(run));
    redis.store.set(CANCEL, JSON.stringify({ startedAt: run.startedAt, requestedBy: 'lead@brokkr.local' }));
    const { service } = await makeService({ redis });

    await expect(service.status()).resolves.toMatchObject({ running: run, cancelRequestedBy: 'lead@brokkr.local' });
  });

  it('reports no running run once its state has expired away', async () => {
    const { service } = await makeService();

    await expect(service.status()).resolves.toMatchObject({ running: null, lastRun: null });
  });

  it('keeps the page working when the database status cannot be read', async () => {
    const databaseStatus = vi.fn().mockRejectedValue(new Error('RedisCloud request failed'));
    const { service } = await makeService({ databaseStatus });

    await expect(service.status()).resolves.toMatchObject({
      databaseStatus: null,
      databaseStatusError: 'RedisCloud request failed',
    });
  });

  it('ignores a malformed last-run record', async () => {
    const redis = makeRedis();
    redis.store.set(LAST_RUN, 'not json');
    const { service } = await makeService({ redis });

    await expect(service.status()).resolves.toMatchObject({ lastRun: null });
  });
});

describe('ZoneAclRunService.listZones', () => {
  it('joins each live zone with its ledger row and the error the last run recorded for it', async () => {
    const redis = makeRedis();
    redis.store.set(
      LAST_RUN,
      JSON.stringify({
        trigger: 'scheduled',
        zoneId: null,
        startedAt: '2026-11-12T00:00:00.000Z',
        finishedAt: '2026-11-12T00:10:00.000Z',
        startedBy: null,
        failure: null,
        result: makeResult({ errors: [{ zoneId: 'z2', message: 'RedisCloud unreachable' }] }),
      }),
    );
    const updatedAt = new Date('2026-11-12T21:44:22.000Z');
    const { service } = await makeService({
      redis,
      zones: [
        { id: 'z1', name: 'Alpha', uuidSuffix: '1a2b3', _count: { devices: 12 } },
        { id: 'z2', name: 'Beta', uuidSuffix: null, _count: { devices: 0 } },
      ],
      ledger: [
        {
          zoneId: 'z1',
          userId: '30',
          roleId: '20',
          ruleId: '10',
          wrappedPassword: 'w',
          wrappedEncKey: 'w',
          state: 'active',
          updatedAt,
        },
      ],
    });

    const { zones } = await service.listZones();

    expect(zones).toEqual([
      {
        zoneId: 'z1',
        zoneName: 'Alpha',
        uuidSuffix: '1a2b3',
        deviceCount: 12,
        ledgerState: 'active',
        hasCredential: true,
        userId: '30',
        roleId: '20',
        ruleId: '10',
        ledgerUpdatedAt: '2026-11-12T21:44:22.000Z',
        lastError: null,
      },
      {
        zoneId: 'z2',
        zoneName: 'Beta',
        uuidSuffix: null,
        deviceCount: 0,
        ledgerState: null,
        hasCredential: false,
        userId: null,
        roleId: null,
        ruleId: null,
        ledgerUpdatedAt: null,
        lastError: 'RedisCloud unreachable',
      },
    ]);
  });

  it('reports no error for a zone the last run did not touch', async () => {
    const { service } = await makeService({ zones: [{ id: 'z1', name: 'Alpha', uuidSuffix: null, _count: { devices: 0 } }] });

    const { zones } = await service.listZones();

    expect(zones[0]).toMatchObject({ lastError: null });
  });
});
