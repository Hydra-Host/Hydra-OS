// Pins the processor config BullmqProcessorService falls back to when it gets none, or only a lock-lost delay.
// In-memory lock-wait cache and a fixed clock; imports stay on the handlers.service path.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentNotConnected } from '@repo/agent-channel-server';
import { LockLost } from '../../saga-framework/saga-runner.service.js';
import { LOCK_LOST_REDELAY_SECONDS } from '../bullmq.types.js';
import {
  BullmqProcessorService,
  CrossZctrlHandoff,
  DeviceLockUnavailable,
  type InboundEnvelopeOpener,
  type JobHandler,
  type LifecycleNotifications,
  type LifecyclePlanFailure,
  type ProcessableJob,
} from '../handlers.service.js';

const NOW_MS = Date.parse('2026-11-30T12:00:00Z');
const NOW_S = NOW_MS / 1_000;
const THIRTY_DAYS_S = 30 * 86_400;
const PLAN = { plan_id: 'plan-1', saga_name: 'provision', payload: { device_id: 'dev-1' } };

type MoveToDelayedFn = ProcessableJob<unknown>['scripts']['moveToDelayed'];

interface Recorder {
  logs: Array<[string, string]>;
  moves: Array<Parameters<MoveToDelayedFn>>;
  store: Map<string, string>;
  ttls: Array<number | undefined>;
  failPlan: ReturnType<typeof vi.fn<LifecyclePlanFailure['failPlan']>>;
  notify: ReturnType<typeof vi.fn<LifecycleNotifications['notifyStepTransition']>>;
}

function recorder(): Recorder {
  return {
    logs: [],
    moves: [],
    store: new Map(),
    ttls: [],
    failPlan: vi.fn<LifecyclePlanFailure['failPlan']>(async () => undefined),
    notify: vi.fn<LifecycleNotifications['notifyStepTransition']>(async () => undefined),
  };
}

const PASSTHROUGH: InboundEnvelopeOpener = {
  async open(j) {
    return { payload: j.data, createdAtMs: NOW_MS, isZctrlLocal: false };
  },
};

function job(rec: Recorder): ProcessableJob<unknown> {
  return {
    id: 'job-1',
    name: 'saga.run',
    data: { ...PLAN },
    queue: { name: 'lifecycle', opts: { concurrency: 1 } },
    scripts: {
      moveToDelayed: async (...args) => {
        rec.moves.push(args);
      },
    },
  };
}

function processor(rec: Recorder, handler: JobHandler, lockLostDelayMs?: number): BullmqProcessorService {
  return new BullmqProcessorService(
    { 'saga.run': handler },
    PASSTHROUGH,
    {
      info: async (message) => void rec.logs.push(['info', message]),
      warning: async (message) => void rec.logs.push(['warning', message]),
      error: async (message) => void rec.logs.push(['error', message]),
    },
    lockLostDelayMs,
    {
      get: async (key) => rec.store.get(key) ?? null,
      set: async (key, value, ttl) => {
        rec.ttls.push(ttl);
        rec.store.set(key, value);
      },
      delete: async (key) => (rec.store.delete(key) ? 1 : 0),
    },
    { failPlan: rec.failPlan },
    { notifyStepTransition: rec.notify },
  );
}

function stashLockWait(rec: Recorder, elapsedSeconds: number): void {
  rec.store.set(
    'lockwait:job-1',
    JSON.stringify({
      first_deferred_at: NOW_S - elapsedSeconds,
      first_blocked_at: NOW_S - elapsedSeconds,
      attempts: 3,
      reason: 'lock_contention',
      lock_key: 'device:dev-1',
      last_notified_at: 0,
    }),
  );
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

const lockContention: JobHandler = async () => {
  throw new DeviceLockUnavailable('device:dev-1');
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_MS);
});

afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  ['no config', undefined],
  ['only a lock-lost delay', 12_000],
])('with %s', (_label, lockLostDelayMs) => {
  it('never fails a lock wait on a hard cap, and keeps the lock-wait state for an hour', async () => {
    const rec = recorder();
    stashLockWait(rec, THIRTY_DAYS_S);
    const error = await rejection(processor(rec, lockContention, lockLostDelayMs).process(job(rec), 'tok'));
    expect(error).toBeInstanceOf(CrossZctrlHandoff);
    expect(rec.failPlan).not.toHaveBeenCalled();
    expect(rec.moves).toHaveLength(1);
    expect(rec.ttls).toEqual([3_600]);
  });

  it('starts lock-wait warnings at 60 seconds', async () => {
    const early = recorder();
    stashLockWait(early, 59);
    await rejection(processor(early, lockContention, lockLostDelayMs).process(job(early), 'tok'));
    expect(early.logs.filter(([level]) => level === 'warning')).toEqual([]);
    expect(early.notify).not.toHaveBeenCalled();

    const late = recorder();
    stashLockWait(late, 61);
    await rejection(processor(late, lockContention, lockLostDelayMs).process(job(late), 'tok'));
    expect(late.logs.filter(([level]) => level === 'warning')).toEqual([
      ['warning', 'Lock contention on device:dev-1: 61s elapsed, 4 attempts, holder=? (?)'],
    ]);
    expect(late.notify).toHaveBeenCalledTimes(1);
  });

  it('never fails an agent wait on a hard cap', async () => {
    const rec = recorder();
    rec.store.set('handoff-defer:job-1', JSON.stringify({ first_deferred_at: NOW_S - THIRTY_DAYS_S, attempts: 50 }));
    const handler: JobHandler = async () => {
      throw new AgentNotConnected('dev-1');
    };
    const error = await rejection(processor(rec, handler, lockLostDelayMs).process(job(rec), 'tok'));
    expect(error).toBeInstanceOf(CrossZctrlHandoff);
    expect(rec.failPlan).not.toHaveBeenCalled();
    expect(rec.moves).toHaveLength(1);
    expect(rec.moves[0]?.[4]).toMatchObject({ skipAttempt: true });
  });

  it('redelays a lost lock by the given delay, or by the lock-lost default', async () => {
    const rec = recorder();
    const handler: JobHandler = async () => {
      throw new LockLost('lease gone');
    };
    const error = await rejection(processor(rec, handler, lockLostDelayMs).process(job(rec), 'tok'));
    expect(error).toBeInstanceOf(CrossZctrlHandoff);
    expect(rec.moves[0]?.[2]).toBe(lockLostDelayMs ?? 90_000);
    expect(LOCK_LOST_REDELAY_SECONDS * 1_000).toBe(90_000);
  });
});
