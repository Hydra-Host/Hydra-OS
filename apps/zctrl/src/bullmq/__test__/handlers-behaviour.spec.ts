// Pins BullmqProcessorService dispatch, fail-closed opening, lock and handoff redelays, and the events it emits.
// Fake handlers, an in-memory lock-wait cache and a fixed clock; imports stay on the handlers.service path.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentNotConnected } from '@repo/agent-channel-server';
import type { LiveAgentSignals } from '@repo/hub-zctrl-protocol';
import type { LiveAgentSignalCollectorLike } from '../../hydraos-live/live-agent-signals.js';
import { LockLost } from '../../saga-framework/saga-runner.service.js';
import { SealedEnvelopeService } from '../../zone-crypto/sealed-envelope.service.js';
import { resetZoneCryptoConfigForTests } from '../../zone-crypto/zone-crypto.config.js';
import { ZoneCryptoService } from '../../zone-crypto/zone-crypto.service.js';
import { AgentLost, AgentWaitExceeded, DeviceLockWaitExceeded, UnknownSagaWorkflow } from '../bullmq.types.js';
import {
  BullmqProcessorService,
  CrossZctrlHandoff,
  DeviceLockUnavailable,
  JOB_NAME,
  type BullmqProcessorConfig,
  type InboundEnvelopeOpener,
  type JobHandler,
  type AgentLossReader,
  type LifecycleNotifications,
  type LifecyclePlanFailure,
  type LockWaitCache,
  type ProcessableJob,
} from '../handlers.service.js';
import { InboundEnvelopeOpenerService } from '../inbound-envelope.service.js';
import { openZctrlLocalJob } from '../zctrl-local-sig.js';

const NOW_MS = Date.parse('2026-11-30T12:00:00Z');
const NOW_S = NOW_MS / 1_000;
const ROOT = Buffer.alloc(32, 7);
const PLAN = {
  plan_id: 'plan-1',
  saga_name: 'provision',
  payload: { device_id: 'dev-1' },
  metadata: { origin: 'hub' },
};

type MoveToDelayedFn = ProcessableJob<unknown>['scripts']['moveToDelayed'];

interface Recorder {
  logs: Array<[string, string, unknown]>;
  moves: Array<Parameters<MoveToDelayedFn>>;
  store: Map<string, string>;
  sets: Array<[string, string, number | undefined, string | undefined]>;
  deletes: string[];
  failPlan: ReturnType<typeof vi.fn<LifecyclePlanFailure['failPlan']>>;
  notify: ReturnType<typeof vi.fn<LifecycleNotifications['notifyStepTransition']>>;
}

function recorder(): Recorder {
  return {
    logs: [],
    moves: [],
    store: new Map(),
    sets: [],
    deletes: [],
    failPlan: vi.fn<LifecyclePlanFailure['failPlan']>(async () => undefined),
    notify: vi.fn<LifecycleNotifications['notifyStepTransition']>(async () => undefined),
  };
}

function job(rec: Recorder, data: unknown, name = 'saga.run', id: string | null = 'job-1'): ProcessableJob<unknown> {
  return {
    id,
    name,
    data,
    queue: { name: 'lifecycle', opts: { concurrency: 1 } },
    scripts: {
      moveToDelayed: async (...args) => {
        rec.moves.push(args);
      },
    },
  };
}

const PASSTHROUGH: InboundEnvelopeOpener = {
  async open(j) {
    return { payload: j.data, createdAtMs: NOW_MS, isZctrlLocal: false };
  },
};

function processor(
  rec: Recorder,
  handlers: Readonly<Record<string, JobHandler | undefined>>,
  config: Partial<BullmqProcessorConfig> = {},
  zoneCrypto?: ZoneCryptoService,
  opener: InboundEnvelopeOpener = PASSTHROUGH,
  agentLoss: AgentLossReader | null = null,
  planManager: LifecyclePlanFailure = { failPlan: rec.failPlan },
  signals: LiveAgentSignalCollectorLike | null = null,
): BullmqProcessorService {
  const cache: LockWaitCache = {
    get: async (key) => rec.store.get(key) ?? null,
    set: async (key, value, ttl, jobId) => {
      rec.sets.push([key, value, ttl, jobId]);
      rec.store.set(key, value);
    },
    delete: async (key) => {
      rec.deletes.push(key);
      return rec.store.delete(key) ? 1 : 0;
    },
  };
  return new BullmqProcessorService(
    handlers,
    opener,
    {
      info: async (message, context) => void rec.logs.push(['info', message, context]),
      warning: async (message, context) => void rec.logs.push(['warning', message, context]),
      error: async (message, context) => void rec.logs.push(['error', message, context]),
    },
    {
      lockWaitWarningSeconds: 60,
      lockWaitHardCapSeconds: 0,
      lockLostRedelaySeconds: 90,
      agentWaitHardCapSeconds: 0,
      ...config,
    },
    cache,
    planManager,
    { notifyStepTransition: rec.notify },
    zoneCrypto,
    agentLoss,
    () => signals,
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

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW_MS);
});

afterEach(() => {
  new ZoneCryptoService().clear();
  vi.unstubAllEnvs();
  resetZoneCryptoConfigForTests();
  vi.useRealTimers();
});

describe('dispatch', () => {
  it('runs the handler registered for the job name with the opened payload and token, and returns its result', async () => {
    const rec = recorder();
    const other = vi.fn<JobHandler>(async () => 'other');
    const handler = vi.fn<JobHandler>(async () => ({ ok: true }));
    const j = job(rec, { ...PLAN });
    await expect(processor(rec, { 'saga.run': handler, other }).process(j, 'tok-1')).resolves.toEqual({ ok: true });
    expect(other).not.toHaveBeenCalled();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler.mock.calls[0]?.[0]).toBe(j);
    expect(handler.mock.calls[0]?.[1]).toBe('tok-1');
    expect(j).toMatchObject({ data: PLAN, isZctrlLocal: false, createdAtMs: NOW_MS });
    expect(rec.logs).toEqual([['info', 'Processing job: name=saga.run id=job-1', { jobId: 'plan-1' }]]);
    expect(rec.deletes).toEqual(['handoff-defer:job-1']);
    expect(rec.moves).toEqual([]);
  });

  it('stamps the inventory saga name on collection.run unless the payload names one', async () => {
    const rec = recorder();
    const seen: unknown[] = [];
    const handler: JobHandler = async (j) => void seen.push({ ...j.data });
    const p = processor(rec, { [JOB_NAME.COLLECTION_RUN]: handler });
    await p.process(job(rec, { devices: [] }, JOB_NAME.COLLECTION_RUN), 'tok');
    await p.process(job(rec, { devices: [], saga_name: 'custom' }, JOB_NAME.COLLECTION_RUN), 'tok');
    expect(seen).toEqual([
      { devices: [], saga_name: 'inventory_collection' },
      { devices: [], saga_name: 'custom' },
    ]);
  });

  it('rejects an unknown job name with an error log and no handler call', async () => {
    const rec = recorder();
    const handler = vi.fn<JobHandler>(async () => 'ran');
    const error = await rejection(processor(rec, { 'saga.run': handler }).process(job(rec, PLAN, 'nope'), 'tok'));
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: 'No handler registered for job type: nope' });
    expect(handler).not.toHaveBeenCalled();
    expect(rec.logs).toEqual([
      ['info', 'Processing job: name=nope id=job-1', { jobId: 'plan-1' }],
      ['error', 'No handler registered for job type: nope', { jobId: 'plan-1' }],
    ]);
  });

  it('rejects a payload that is not a plain object before logging or dispatch', async () => {
    const rec = recorder();
    const handler = vi.fn<JobHandler>(async () => 'ran');
    const error = await rejection(processor(rec, { 'saga.run': handler }).process(job(rec, ['x']), 'tok'));
    expect(error).toBeInstanceOf(TypeError);
    expect(error).toMatchObject({ message: 'Expected a plain object but received array' });
    expect(rec.logs).toEqual([]);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('zone crypto required but not loaded', () => {
  it('fails closed in the opener: no handler, no delay, the opener error propagates', async () => {
    vi.stubEnv('BROKKR_HUB_URL', 'https://hub.example.test');
    resetZoneCryptoConfigForTests();
    const zone = new ZoneCryptoService();
    zone.clear();
    const openerLogs: string[] = [];
    const opener = new InboundEnvelopeOpenerService(
      new SealedEnvelopeService(zone),
      zone,
      { getZoneId: () => 'zone-1' },
      { error: async (message: string) => void openerLogs.push(message) },
      'collection',
    );
    const rec = recorder();
    const handler = vi.fn<JobHandler>(async () => 'ran');
    const error = await rejection(
      processor(rec, { 'saga.run': handler }, {}, zone, opener).process(job(rec, PLAN), 't'),
    );
    expect(error).toMatchObject({
      name: 'ZoneCryptoNotLoadedError',
      message: 'zone_crypto_not_loaded: queue=lifecycle, name=saga.run',
    });
    expect(handler).not.toHaveBeenCalled();
    expect(rec.moves).toEqual([]);
    expect(rec.logs).toEqual([]);
    expect(openerLogs).toEqual([expect.stringContaining('(reason=zone_crypto_not_loaded)')]);
  });
});

describe('lock contention', () => {
  it('delays a DeviceLockUnavailable without spending an attempt and raises CrossZctrlHandoff', async () => {
    const rec = recorder();
    const handler: JobHandler = async () => {
      throw new DeviceLockUnavailable('device:dev-1', { plan_id: 'plan-0', saga_name: 'deprovision' });
    };
    const error = await rejection(processor(rec, { 'saga.run': handler }).process(job(rec, { ...PLAN }), 'tok'));
    expect(error).toBeInstanceOf(CrossZctrlHandoff);
    expect(error).toMatchObject({ name: 'CrossZctrlHandoff', message: 'lock contention: device:dev-1' });
    expect(rec.moves).toEqual([
      [
        'job-1',
        NOW_MS,
        5_000,
        'tok',
        { fieldsToUpdate: undefined, fetchNext: false, workerOpts: { concurrency: 1 }, skipAttempt: true },
      ],
    ]);
    expect(rec.deletes).toEqual(['handoff-defer:job-1']);
    expect(rec.sets).toHaveLength(1);
    expect(rec.sets[0]?.[0]).toBe('lockwait:job-1');
    expect(rec.sets[0]?.[2]).toBe(3_600);
    expect(JSON.parse(rec.sets[0]?.[1] ?? '')).toEqual({
      first_deferred_at: NOW_S,
      first_blocked_at: NOW_S,
      attempts: 1,
      reason: 'lock_contention',
      lock_key: 'device:dev-1',
      last_notified_at: 0,
      holder_plan_id: 'plan-0',
      holder_saga_name: 'deprovision',
    });
    expect(rec.logs.filter(([level]) => level !== 'info')).toEqual([]);
    expect(rec.logs.at(-1)).toEqual([
      'info',
      'BullMQ job job-1 (saga.run) rescheduled to delayed (+5000ms): lock contention: device:dev-1',
      undefined,
    ]);
  });

  it('warns and emits a blocked lock_wait event once the wait passes the warning threshold', async () => {
    const rec = recorder();
    const stashed = {
      first_deferred_at: NOW_S - 120,
      first_blocked_at: NOW_S - 120,
      attempts: 3,
      reason: 'lock_contention',
      lock_key: 'device:dev-1',
      last_notified_at: 0,
    };
    rec.store.set('lockwait:job-1', JSON.stringify(stashed));
    const handler: JobHandler = async () => {
      throw new DeviceLockUnavailable('device:dev-1');
    };
    const error = await rejection(processor(rec, { 'saga.run': handler }).process(job(rec, { ...PLAN }), 'tok'));
    expect(error).toBeInstanceOf(CrossZctrlHandoff);
    expect(rec.logs).toContainEqual([
      'warning',
      'Lock contention on device:dev-1: 120s elapsed, 4 attempts, holder=? (?)',
      { jobId: 'plan-1' },
    ]);
    expect(rec.notify.mock.calls).toEqual([
      [
        {
          planId: 'plan-1',
          stepName: 'lock_wait',
          status: 'blocked',
          deviceId: 'dev-1',
          error: null,
          result: { lock_wait: { ...stashed, attempts: 4 } },
          metadata: { origin: 'hub', saga_name: 'provision' },
        },
      ],
    ]);
    expect(JSON.parse(rec.sets[0]?.[1] ?? '')).toEqual({ ...stashed, attempts: 4, last_notified_at: NOW_S });
  });

  it('fails the plan with lock_wait and plan events past the hard cap', async () => {
    const rec = recorder();
    const stashed = {
      first_deferred_at: NOW_S - 100,
      first_blocked_at: NOW_S - 100,
      attempts: 2,
      reason: 'lock_contention',
      lock_key: 'device:dev-1',
      last_notified_at: 0,
    };
    rec.store.set('lockwait:job-1', JSON.stringify(stashed));
    const handler: JobHandler = async () => {
      throw new DeviceLockUnavailable('device:dev-1', { plan_id: 'plan-0', saga_name: 'deprovision' });
    };
    const p = processor(rec, { 'saga.run': handler }, { lockWaitHardCapSeconds: 10 });
    const error = await rejection(p.process(job(rec, { ...PLAN, device_id: 'top' }), 'tok'));
    const hardCapError = 'Lock wait exceeded hard cap (10s) on device:dev-1 held by deprovision';
    expect(error).toBeInstanceOf(DeviceLockWaitExceeded);
    expect(rec.moves).toEqual([]);
    expect(rec.failPlan.mock.calls).toEqual([['plan-1', hardCapError]]);
    const lockWait = { ...stashed, attempts: 3, holder_plan_id: 'plan-0', holder_saga_name: 'deprovision' };
    expect(rec.notify.mock.calls).toEqual([
      [
        {
          planId: 'plan-1',
          stepName: 'lock_wait',
          status: 'failed',
          deviceId: 'dev-1',
          error: hardCapError,
          result: { lock_wait: lockWait },
          metadata: { origin: 'hub', saga_name: 'provision' },
        },
      ],
      [
        {
          planId: 'plan-1',
          stepName: '__plan__',
          status: 'failed',
          deviceId: 'dev-1',
          error: hardCapError,
          result: { error_code: 'lock_wait_exceeded', retryable: true },
          metadata: { origin: 'hub', saga_name: 'provision' },
        },
      ],
    ]);
    expect(rec.logs).toContainEqual([
      'error',
      'Lock wait hard cap exceeded on device:dev-1: 100s elapsed, 3 attempts, holder=plan-0 (deprovision)',
      { jobId: 'plan-1' },
    ]);
  });
});

describe('handoffs', () => {
  it('rethrows a CrossZctrlHandoff from the handler untouched, without a delay or an error log', async () => {
    const rec = recorder();
    const thrown = new CrossZctrlHandoff('already moved');
    const handler: JobHandler = async () => {
      throw thrown;
    };
    const error = await rejection(processor(rec, { 'saga.run': handler }).process(job(rec, { ...PLAN }), 'tok'));
    expect(error).toBe(thrown);
    expect(rec.moves).toEqual([]);
    expect(rec.deletes).toEqual([]);
    expect(rec.logs.filter(([level]) => level === 'error')).toEqual([]);
  });

  it('turns an unreachable agent into a skipAttempt delay and a CrossZctrlHandoff', async () => {
    const rec = recorder();
    rec.store.set('lockwait:job-1', '{"bad":true}');
    const handler: JobHandler = async () => {
      throw new AgentNotConnected('dev-1');
    };
    const error = await rejection(processor(rec, { 'saga.run': handler }).process(job(rec, { ...PLAN }), 'tok'));
    expect(error).toBeInstanceOf(CrossZctrlHandoff);
    expect(error).toMatchObject({
      message: 'cross-zone-controller handoff: no local gRPC session for device dev-1',
    });
    expect(rec.deletes).toEqual(['lockwait:job-1']);
    expect(rec.sets).toEqual([
      ['handoff-defer:job-1', JSON.stringify({ first_deferred_at: NOW_S, attempts: 1 }), 3_600, 'plan-1'],
    ]);
    expect(rec.moves).toHaveLength(1);
    expect(rec.moves[0]?.slice(0, 4)).toEqual(['job-1', NOW_MS, 5_000, 'tok']);
    expect(rec.moves[0]?.[4]).toMatchObject({ skipAttempt: true, fetchNext: false });
    expect(rec.logs.filter(([level]) => level !== 'info')).toEqual([
      ['warning', 'Discarding malformed lock-wait state for job job-1', { jobId: 'plan-1' }],
    ]);
  });

  it('fails the plan with agent_wait and plan events past the agent-wait hard cap', async () => {
    const rec = recorder();
    rec.store.set('handoff-defer:job-1', JSON.stringify({ first_deferred_at: NOW_S - 700, attempts: 4 }));
    const handler: JobHandler = async () => {
      throw new AgentNotConnected('dev-1');
    };
    const p = processor(rec, { 'saga.run': handler }, { agentWaitHardCapSeconds: 600 });
    const error = await rejection(p.process(job(rec, { ...PLAN }), 'tok'));
    const hardCapError = 'Agent wait exceeded hard cap (600s): no local gRPC session for device dev-1';
    expect(error).toBeInstanceOf(AgentWaitExceeded);
    expect(error).toMatchObject({ deviceId: 'dev-1', elapsed: 700, attempts: 5 });
    expect(rec.moves).toEqual([]);
    expect(rec.failPlan.mock.calls).toEqual([['plan-1', hardCapError]]);
    expect(rec.notify.mock.calls.map(([event]) => event)).toEqual([
      {
        planId: 'plan-1',
        stepName: 'agent_wait',
        status: 'failed',
        deviceId: 'dev-1',
        error: hardCapError,
        result: { agent_wait: { first_deferred_at: NOW_S - 700, attempts: 5 } },
        metadata: { origin: 'hub', saga_name: 'provision' },
      },
      {
        planId: 'plan-1',
        stepName: '__plan__',
        status: 'failed',
        deviceId: 'dev-1',
        error: hardCapError,
        metadata: { origin: 'hub', saga_name: 'provision' },
      },
    ]);
  });

  describe('the saga device agent lost mid-plan', () => {
    const PLAN_START_S = NOW_S - 1_800;
    const GRACE_S = 120;

    function withPlan(rec: Recorder, steps: Array<{ result: unknown }> = []): LifecyclePlanFailure {
      return {
        failPlan: rec.failPlan,
        getPlan: async () => ({ created_at: PLAN_START_S - 5, started_at: PLAN_START_S, steps }),
      };
    }

    function lostAt(lostAtMs: number | null): AgentLossReader {
      return async () => ({ lost: lostAtMs !== null, lostAtMs, peerIp: '10.9.0.7' });
    }

    const agentGone: JobHandler = async () => {
      throw new AgentNotConnected('dev-1');
    };

    function run(
      rec: Recorder,
      loss: AgentLossReader,
      config: Partial<BullmqProcessorConfig> = {},
      steps: Array<{ result: unknown }> = [],
    ) {
      return rejection(
        processor(
          rec,
          { 'saga.run': agentGone },
          { agentWaitHardCapSeconds: 3_600, agentLossGraceSeconds: GRACE_S, ...config },
          undefined,
          PASSTHROUGH,
          loss,
          withPlan(rec, steps),
        ).process(job(rec, { ...PLAN }), 'tok'),
      );
    }

    it('fails the plan once the grace period after the close has run out, long before the hard cap', async () => {
      const rec = recorder();
      const lostAtMs = NOW_MS - (GRACE_S + 1) * 1_000;

      const error = await run(rec, lostAt(lostAtMs));

      expect(error).toBeInstanceOf(AgentLost);
      expect(error).toMatchObject({ deviceId: 'dev-1', lostAtMs, graceSeconds: GRACE_S });
      expect(rec.moves).toEqual([]);
      expect(rec.failPlan).toHaveBeenCalledExactlyOnceWith('plan-1', expect.stringContaining('did not reopen within 120s'));
      expect(rec.notify.mock.calls.map(([event]) => event)).toEqual([
        expect.objectContaining({
          stepName: 'agent_wait',
          status: 'failed',
          result: {
            agent_wait: { first_deferred_at: NOW_S, attempts: 1 },
            agent_lost: { lost_at_ms: lostAtMs, grace_seconds: GRACE_S },
          },
        }),
        expect.objectContaining({ stepName: '__plan__', status: 'failed' }),
      ]);
    });

    it('sends the failure-time signals of the lost agent with the agent_wait failure', async () => {
      const rec = recorder();
      const lostAtMs = NOW_MS - (GRACE_S + 1) * 1_000;
      const signals: LiveAgentSignals = {
        trigger: 'lost',
        since_ms: lostAtMs,
        live_ip: '10.9.0.7',
        reachable: true,
        session_attempts: 0,
        rejected_attempts: 0,
        bmc_power: 'on',
        rebooted: false,
      };
      const collect = vi.fn(async () => signals);

      await rejection(
        processor(
          rec,
          { 'saga.run': agentGone },
          { agentWaitHardCapSeconds: 3_600, agentLossGraceSeconds: GRACE_S },
          undefined,
          PASSTHROUGH,
          lostAt(lostAtMs),
          withPlan(rec),
          { collect },
        ).process(job(rec, { ...PLAN }), 'tok'),
      );

      expect(collect).toHaveBeenCalledExactlyOnceWith({
        jobId: 'plan-1',
        deviceId: 'dev-1',
        trigger: 'lost',
        sinceMs: lostAtMs,
        liveIp: '10.9.0.7',
        payload: PLAN.payload,
      });
      expect(rec.notify.mock.calls[0]?.[0]).toMatchObject({
        stepName: 'agent_wait',
        result: { live_agent_signals: signals },
      });
    });

    it('keeps redelaying inside the grace period, no later than the moment it runs out', async () => {
      const rec = recorder();
      rec.store.set('handoff-defer:job-1', JSON.stringify({ first_deferred_at: NOW_S - 90, attempts: 9 }));

      const error = await run(rec, lostAt(NOW_MS - 100_000));

      expect(error).toBeInstanceOf(CrossZctrlHandoff);
      expect(rec.failPlan).not.toHaveBeenCalled();
      expect(rec.moves[0]?.slice(0, 3)).toEqual(['job-1', NOW_MS, 21_000]);
    });

    it('waits to the hard cap when the agent closed before this plan started', async () => {
      const rec = recorder();

      const error = await run(rec, lostAt(PLAN_START_S * 1_000 - 1));

      expect(error).toBeInstanceOf(CrossZctrlHandoff);
      expect(rec.failPlan).not.toHaveBeenCalled();
    });

    it.each([
      ['powered the device off just before the close', { verified: true, powered_off_at_ms: NOW_MS - 640_000 }],
      ['powered the device on after the close', { power_state: 'on', powered_on_at_ms: NOW_MS - 300_000 }],
    ])('waits to the hard cap when the plan itself %s, since the boot can outlast the grace', async (_label, result) => {
      const rec = recorder();

      const error = await run(rec, lostAt(NOW_MS - 600_000), {}, [{ result }]);

      expect(error).toBeInstanceOf(CrossZctrlHandoff);
      expect(rec.failPlan).not.toHaveBeenCalled();
    });

    it('still fails a loss that came well after the plan last powered the device on', async () => {
      const rec = recorder();

      const error = await run(rec, lostAt(NOW_MS - 600_000), {}, [
        { result: { verified: true, powered_on_at_ms: NOW_MS - 1_200_000 } },
      ]);

      expect(error).toBeInstanceOf(AgentLost);
    });

    it('waits to the hard cap while another zone controller still holds the agent session', async () => {
      const rec = recorder();

      const error = await run(rec, lostAt(null));

      expect(error).toBeInstanceOf(CrossZctrlHandoff);
      expect(rec.failPlan).not.toHaveBeenCalled();
    });

    it('waits to the hard cap when the missing agent is not the saga device', async () => {
      const rec = recorder();
      const otherAgent: JobHandler = async () => {
        throw new AgentNotConnected('dev-2');
      };

      const error = await rejection(
        processor(
          rec,
          { 'saga.run': otherAgent },
          { agentWaitHardCapSeconds: 3_600, agentLossGraceSeconds: GRACE_S },
          undefined,
          PASSTHROUGH,
          lostAt(NOW_MS - 600_000),
          withPlan(rec),
        ).process(job(rec, { ...PLAN }), 'tok'),
      );

      expect(error).toBeInstanceOf(CrossZctrlHandoff);
      expect(rec.failPlan).not.toHaveBeenCalled();
    });

    it('waits to the hard cap when the grace period is turned off', async () => {
      const rec = recorder();

      const error = await run(rec, lostAt(NOW_MS - 600_000), { agentLossGraceSeconds: 0 });

      expect(error).toBeInstanceOf(CrossZctrlHandoff);
      expect(rec.failPlan).not.toHaveBeenCalled();
    });

    it('waits to the hard cap and warns when the session record cannot be read', async () => {
      const rec = recorder();

      const error = await run(rec, async () => {
        throw new Error('redis away');
      });

      expect(error).toBeInstanceOf(CrossZctrlHandoff);
      expect(rec.failPlan).not.toHaveBeenCalled();
      expect(rec.logs).toContainEqual(['warning', expect.stringContaining('redis away'), { jobId: 'plan-1' }]);
    });
  });

  it('redelays a lost lock after the configured delay with a warning', async () => {
    const rec = recorder();
    const handler: JobHandler = async () => {
      throw new LockLost('lease gone');
    };
    const error = await rejection(processor(rec, { 'saga.run': handler }).process(job(rec, { ...PLAN }), 'tok'));
    expect(error).toBeInstanceOf(CrossZctrlHandoff);
    expect(error).toMatchObject({ message: expect.stringMatching(/^lock recovery: /) });
    expect(rec.moves[0]?.slice(0, 4)).toEqual(['job-1', NOW_MS, 90_000, 'tok']);
    expect(rec.moves[0]?.[4]).toMatchObject({ skipAttempt: true });
    expect(rec.logs.filter(([level]) => level === 'warning')).toEqual([
      ['warning', expect.stringMatching(/^Saga 'provision' aborted for plan plan-1: /), { jobId: 'plan-1' }],
    ]);
  });

  it('reseals the payload as a zone-controller-local job when zone crypto is active', async () => {
    const zone = new ZoneCryptoService();
    zone.set({
      zonePriv: Buffer.alloc(32, 1),
      zonePub: Buffer.alloc(32, 2),
      hubPub: Buffer.alloc(32, 3),
      zctrlLocalRoot: ROOT,
      enrolledAt: NOW_MS,
    });
    const rec = recorder();
    const handler: JobHandler = async () => {
      throw new DeviceLockUnavailable('device:dev-1');
    };
    await rejection(processor(rec, { 'saga.run': handler }, {}, zone).process(job(rec, { ...PLAN }), 'tok'));
    const fields = rec.moves[0]?.[4].fieldsToUpdate;
    const envelope: unknown = JSON.parse(String(fields?.data));
    if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope)) throw new Error('no envelope');
    expect(Object.keys(fields ?? {})).toEqual(['data']);
    expect(
      openZctrlLocalJob(ROOT, Object.fromEntries(Object.entries(envelope)), {
        job_id: 'job-1',
        job_name: 'saga.run',
        queue_name: 'lifecycle',
      }),
    ).toEqual(PLAN);
  });
});

describe('handler failures', () => {
  it('logs a handler error once and rethrows the same error', async () => {
    const rec = recorder();
    const thrown = new Error('boom');
    const handler: JobHandler = async () => {
      throw thrown;
    };
    const error = await rejection(processor(rec, { 'saga.run': handler }).process(job(rec, { ...PLAN }), 'tok'));
    expect(error).toBe(thrown);
    expect(rec.logs.filter(([level]) => level === 'error')).toEqual([
      ['error', 'Job handler failed: name=saga.run id=job-1: boom', { jobId: 'plan-1' }],
    ]);
    expect(rec.moves).toEqual([]);
    expect(rec.notify).not.toHaveBeenCalled();
  });

  it('reports an unregistered plugin saga as a plan event, then logs and rethrows', async () => {
    const rec = recorder();
    const thrown = new UnknownSagaWorkflow('plugin:ufm:ib_apply');
    const handler: JobHandler = async () => {
      throw thrown;
    };
    const data = { plan_id: 'plan-2', saga_name: 'plugin:ufm:ib_apply', device_id: 'dev-9' };
    const error = await rejection(
      processor(rec, { 'saga.run': handler }).process(job(rec, data, 'saga.run', null), 't'),
    );
    expect(error).toBe(thrown);
    expect(rec.notify.mock.calls).toEqual([
      [
        {
          planId: 'plan-2',
          stepName: '__plan__',
          status: 'failed',
          deviceId: 'dev-9',
          error:
            "saga 'plugin:ufm:ib_apply' is not registered on this zone controller; " +
            'enable its plugin on every zone controller of the zone (BRIDGE_PLUGIN_<ID>_ENABLED)',
          result: { error_code: 'saga_not_registered', retryable: false, saga: 'plugin:ufm:ib_apply' },
          metadata: { saga_name: 'plugin:ufm:ib_apply' },
        },
      ],
    ]);
    expect(rec.logs.filter(([level]) => level === 'error')).toEqual([
      [
        'error',
        'Job handler failed: name=saga.run id=: Unknown saga workflow: plugin:ufm:ib_apply',
        { jobId: 'plan-2' },
      ],
    ]);
    expect(rec.deletes).toEqual([]);
  });

  it('keeps going when a notification fails, with a warning', async () => {
    const rec = recorder();
    rec.notify.mockRejectedValue(new Error('hub down'));
    const handler: JobHandler = async () => {
      throw new UnknownSagaWorkflow('plugin:ufm:ib_apply');
    };
    await rejection(processor(rec, { 'saga.run': handler }).process(job(rec, { ...PLAN }), 'tok'));
    expect(rec.logs).toContainEqual([
      'warning',
      'Notification failed for plan plan-1 step __plan__: hub down',
      { jobId: 'plan-1' },
    ]);
  });
});

describe('error classes on the handlers.service path', () => {
  it('keeps instanceof, name and fields for CrossZctrlHandoff and DeviceLockUnavailable', () => {
    const handoff = new CrossZctrlHandoff('moved');
    const lock = new DeviceLockUnavailable('device:x', { plan_id: 'p' });
    const bare = new DeviceLockUnavailable('device:y');
    expect(handoff).toBeInstanceOf(CrossZctrlHandoff);
    expect(handoff).toBeInstanceOf(Error);
    expect(handoff).not.toBeInstanceOf(DeviceLockUnavailable);
    expect(handoff).toMatchObject({ name: 'CrossZctrlHandoff', message: 'moved' });
    expect(lock).toBeInstanceOf(DeviceLockUnavailable);
    expect(lock).toBeInstanceOf(Error);
    expect(lock).not.toBeInstanceOf(CrossZctrlHandoff);
    expect(lock).toMatchObject({
      name: 'DeviceLockUnavailable',
      message: 'device:x is locked by another job',
      lockKey: 'device:x',
      holderInfo: { plan_id: 'p' },
    });
    expect(bare.holderInfo).toBeNull();
  });
});
