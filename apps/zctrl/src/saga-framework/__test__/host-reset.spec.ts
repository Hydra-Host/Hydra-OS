import { describe, expect, it, vi } from 'vitest';

import { HOST_RESET_METADATA_KEY, mergePlanHostReset, readPlanHostReset } from '../host-reset';
import { NotificationsService, type ResultsQueueProducer } from '../notifications.service';
import {
  deserializeLifecyclePlan,
  PlanManagerService,
  type RedisLike,
  serializeLifecyclePlan,
} from '../plan-manager.service';
import type { LifecyclePlan } from '../plan.types';
import { LockLost, SagaRunnerService } from '../saga-runner.service';
import type { SagaSteps } from '../saga.types';
import { JobStatus } from '../state.types';

const RESET_AT_MS = 1_726_000_000_000;
const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function memoryRedis(): RedisLike {
  const store = new Map<string, string>();
  return {
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      store.set(key, value);
      return 'OK';
    },
    setIfUnchanged: async (key, expected, value) => {
      if ((store.get(key) ?? null) !== expected) return false;
      store.set(key, value);
      return true;
    },
    scan: async () => [...store.keys()],
  };
}

const producer: ResultsQueueProducer = {
  enqueueResult: async () => true,
  enqueueJobCompleted: async () => true,
};

function harness(): { planManager: PlanManagerService; runner: SagaRunnerService } {
  const planManager = new PlanManagerService(
    { redisKeyPrefix: 'test', defaultJobTtlSeconds: 60 },
    memoryRedis(),
    silentLogger,
  );
  const runner = new SagaRunnerService(planManager, new NotificationsService(producer, silentLogger), silentLogger);
  return { planManager, runner };
}

describe('plan host reset fact', () => {
  it('reads a well-formed fact and ignores a malformed one', () => {
    const fact = { reset_at_ms: 5, bmc_stack: 'idrac9', step_name: 'tee_config' };
    expect(readPlanHostReset({ [HOST_RESET_METADATA_KEY]: fact })).toEqual(fact);
    expect(readPlanHostReset({ [HOST_RESET_METADATA_KEY]: { ...fact, reset_at_ms: '5' } })).toBeNull();
    expect(readPlanHostReset({})).toBeNull();
  });

  it('keeps the later reset and ignores an earlier one', () => {
    const first = mergePlanHostReset({ saga_name: 'provision' }, 'disable_os_boot', {
      resetAtMs: 100,
      bmcStack: 'idrac9',
    });
    expect(first).toEqual({
      saga_name: 'provision',
      host_reset: { reset_at_ms: 100, bmc_stack: 'idrac9', step_name: 'disable_os_boot' },
    });
    expect(mergePlanHostReset(first ?? {}, 'tee_config', { resetAtMs: 50, bmcStack: 'idrac9' })).toBeNull();
    expect(
      readPlanHostReset(mergePlanHostReset(first ?? {}, 'tee_config', { resetAtMs: 200, bmcStack: 'idrac9' }) ?? {}),
    ).toEqual({
      reset_at_ms: 200,
      bmc_stack: 'idrac9',
      step_name: 'tee_config',
    });
  });

  it('ignores a reset with the same timestamp as the stored one', () => {
    const stored = { host_reset: { reset_at_ms: 100, bmc_stack: 'idrac9', step_name: 'disable_os_boot' } };
    expect(mergePlanHostReset(stored, 'tee_config', { resetAtMs: 100, bmcStack: 'supermicro' })).toBeNull();
  });

  it('rejects a reset that the reader would drop', () => {
    expect(() => mergePlanHostReset({}, 'tee_config', { resetAtMs: 100, bmcStack: '' })).toThrow();
    expect(() => mergePlanHostReset({}, 'tee_config', { resetAtMs: -1, bmcStack: 'idrac9' })).toThrow();
    expect(() => mergePlanHostReset({}, 'tee_config', { resetAtMs: Number.NaN, bmcStack: 'idrac9' })).toThrow();
  });

  it('survives the plan serializer and deserializer', () => {
    const plan: LifecyclePlan = {
      plan_id: 'plan-1',
      device_id: 'dev-1',
      job_class: 'provision',
      status: JobStatus.RUNNING,
      created_at: 1,
      started_at: 1,
      completed_at: null,
      error: null,
      metadata: { host_reset: { reset_at_ms: RESET_AT_MS, bmc_stack: 'supermicro', step_name: 'tee_config' } },
      steps: [],
    };
    const roundTripped = deserializeLifecyclePlan(JSON.parse(JSON.stringify(serializeLifecyclePlan(plan))));
    expect(readPlanHostReset(roundTripped.metadata)).toEqual({
      reset_at_ms: RESET_AT_MS,
      bmc_stack: 'supermicro',
      step_name: 'tee_config',
    });
  });
});

describe('saga runner host reset recording', () => {
  it('persists a recorded reset under plan metadata before the next step reads it', async () => {
    const { planManager, runner } = harness();
    const seen: Array<Record<string, unknown>> = [];
    const saga: SagaSteps = {
      name: 'reset_fact_saga',
      steps: [
        {
          name: 'reset_host',
          execute: async (ctx) => {
            await ctx.recordHostReset?.({ resetAtMs: RESET_AT_MS, bmcStack: 'idrac9' });
            return { ok: true };
          },
        },
        {
          name: 'read_fact',
          execute: async (ctx) => {
            seen.push(ctx.metadata);
            return { ok: true };
          },
        },
      ],
    };
    await planManager.createPlanFromSaga({
      planId: 'plan-1',
      deviceId: 'dev-1',
      jobClass: 'reset_fact_saga',
      sagaDef: saga,
      metadata: { saga_name: 'reset_fact_saga' },
    });

    await runner.execute(saga, { planId: 'plan-1', payload: {} });

    const expected = { reset_at_ms: RESET_AT_MS, bmc_stack: 'idrac9', step_name: 'reset_host' };
    expect(readPlanHostReset(seen[0] ?? {})).toEqual(expected);
    expect(readPlanHostReset((await planManager.getPlan('plan-1'))?.metadata ?? {})).toEqual(expected);
  });

  it('drops a reset a step records after its lock was lost', async () => {
    const { planManager, runner } = harness();
    let lost = false;
    let signalLoss: () => void = () => undefined;
    const lockLostAt = new Promise<void>((resolve) => {
      signalLoss = resolve;
    });
    let stepDone = false;
    const saga: SagaSteps = {
      name: 'reset_fact_saga',
      steps: [
        {
          name: 'reset_host',
          execute: async (ctx) => {
            lost = true;
            signalLoss();
            await new Promise((resolve) => setTimeout(resolve, 0));
            await ctx.recordHostReset?.({ resetAtMs: RESET_AT_MS, bmcStack: 'idrac9' });
            stepDone = true;
            return { ok: true };
          },
        },
      ],
    };
    await planManager.createPlanFromSaga({
      planId: 'plan-1',
      deviceId: 'dev-1',
      jobClass: 'reset_fact_saga',
      sagaDef: saga,
      metadata: { saga_name: 'reset_fact_saga' },
    });

    await expect(
      runner.execute(saga, { planId: 'plan-1', payload: {}, lockLost: { isSet: () => lost, wait: () => lockLostAt } }),
    ).rejects.toBeInstanceOf(LockLost);
    await vi.waitFor(() => expect(stepDone).toBe(true));

    expect(readPlanHostReset((await planManager.getPlan('plan-1'))?.metadata ?? {})).toBeNull();
  });
});
