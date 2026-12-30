import { isRecord } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import { NotificationsService, type ResultsQueueProducer, type SagaLoggerLike } from '../notifications.service';
import { PlanManagerService, type RedisLike } from '../plan-manager.service';
import { PlanCancelled, SagaRunnerService } from '../saga-runner.service';
import type { SagaStepDef, SagaSteps } from '../saga.types';

const silent: SagaLoggerLike = { info: () => undefined, warn: () => undefined, error: () => undefined };
const PLAN_KEY = 't:plan:plan-cancel';

interface Published {
  readonly stepName: string;
  readonly eventType: string;
  readonly hardwareTouched: boolean | undefined;
}

type MemoryRedis = RedisLike & { readonly store: Map<string, string>; beforeNextWrite: (() => void) | null };

function memoryRedis(): MemoryRedis {
  const store = new Map<string, string>();
  const redis: MemoryRedis = {
    store,
    beforeNextWrite: null,
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string) {
      fireBeforeWrite();
      store.set(key, value);
      return 'OK';
    },
    async setIfUnchanged(key: string, expected: string | null, value: string) {
      fireBeforeWrite();
      if ((store.get(key) ?? null) !== expected) return false;
      store.set(key, value);
      return true;
    },
    async scan() {
      return [...store.keys()];
    },
  };
  function fireBeforeWrite(): void {
    const hook = redis.beforeNextWrite;
    redis.beforeNextWrite = null;
    hook?.();
  }
  return redis;
}

function hubCancels(redis: { readonly store: Map<string, string> }): void {
  const raw: unknown = JSON.parse(redis.store.get(PLAN_KEY) ?? '{}');
  if (!isRecord(raw)) throw new Error('plan-cancel is not persisted');
  redis.store.set(PLAN_KEY, JSON.stringify({ ...raw, status: 'cancelled', completed_at: 1_760_000_100 }));
}

async function run(stepsFor: (redis: MemoryRedis) => SagaStepDef[]) {
  const redis = memoryRedis();
  const published: Published[] = [];
  const producer: ResultsQueueProducer = {
    enqueueResult: async (args) => {
      published.push({ stepName: args.stepName, eventType: args.eventType, hardwareTouched: args.hardwareTouched });
      return true;
    },
    enqueueJobCompleted: async () => {
      published.push({ stepName: '__plan__', eventType: 'job_completed', hardwareTouched: undefined });
      return true;
    },
  };
  const manager = new PlanManagerService({ redisKeyPrefix: 't', defaultJobTtlSeconds: 60 }, redis, silent);
  const runner = new SagaRunnerService(manager, new NotificationsService(producer, silent), silent);
  const saga: SagaSteps = { name: 'demo', steps: stepsFor(redis) };
  await manager.createPlanFromSaga({
    planId: 'plan-cancel',
    deviceId: 'device-1',
    jobClass: 'demo',
    sagaDef: saga,
    queueName: 'lifecycle',
    metadata: { saga_name: 'demo' },
  });
  const finalPlan = await runner.execute(saga, { planId: 'plan-cancel', payload: {} });
  return { finalPlan, published };
}

describe('cancel seam', () => {
  it('ends the plan when a read step raises PlanCancelled, runs no later step and publishes no failure', async () => {
    const ran: string[] = [];
    const { finalPlan, published } = await run(() => [
      {
        name: 'wait_for_brokkr_live',
        effect: 'read',
        execute: async () => {
          ran.push('wait_for_brokkr_live');
          throw new PlanCancelled('plan plan-cancel is cancelled');
        },
      },
      {
        name: 'deploy_os',
        execute: async () => {
          ran.push('deploy_os');
          return { ok: true };
        },
      },
    ]);

    expect(ran).toEqual(['wait_for_brokkr_live']);
    expect(finalPlan?.status).toBe('cancelled');
    expect(finalPlan?.steps[0]).toMatchObject({ status: 'cancelled', error: 'plan plan-cancel is cancelled' });
    expect(published.map((event) => [event.stepName, event.eventType])).toEqual([
      ['__plan__', 'stage_changed'],
      ['wait_for_brokkr_live', 'stage_changed'],
    ]);
  });

  it('refuses a cancel after the first PATCH of a mutating step and stops at the next boundary', async () => {
    const requests: string[] = [];
    let aborted = false;
    const { finalPlan, published } = await run((redis) => [
      {
        name: 'tee_config',
        effect: 'mutating',
        execute: async (ctx) => {
          requests.push('PATCH /Bios/Settings');
          hubCancels(redis);
          requests.push('POST /Actions/ComputerSystem.Reset');
          aborted = ctx.signal?.aborted === true;
          return { action: 'enabled', success: true };
        },
      },
      {
        name: 'deploy_os',
        execute: async () => {
          requests.push('deploy');
          return { ok: true };
        },
      },
    ]);

    expect(requests).toEqual(['PATCH /Bios/Settings', 'POST /Actions/ComputerSystem.Reset']);
    expect(aborted).toBe(false);
    expect(finalPlan?.status).toBe('cancelled');
    expect(finalPlan?.steps[0]).toMatchObject({ status: 'complete', result: { action: 'enabled', success: true } });
    expect(finalPlan?.steps[1]?.status).toBe('pending');
    expect(published.map((event) => [event.stepName, event.eventType])).toEqual([
      ['__plan__', 'stage_changed'],
      ['tee_config', 'stage_changed'],
      ['tee_config', 'stage_changed'],
    ]);
  });

  it('turns a PlanCancelled raised inside a mutating step into a published, touched step failure', async () => {
    const { finalPlan, published } = await run(() => [
      {
        name: 'disable_os_boot',
        effect: 'mutating',
        execute: async () => {
          throw new PlanCancelled('plan plan-cancel is cancelled');
        },
      },
    ]);

    expect(finalPlan?.status).toBe('failed');
    expect(published.filter((event) => event.eventType === 'job_failed')).toEqual([
      { stepName: 'disable_os_boot', eventType: 'job_failed', hardwareTouched: true },
      { stepName: '__plan__', eventType: 'job_failed', hardwareTouched: true },
    ]);
  });

  it('keeps a cancel that lands between the read and the write of a step result', async () => {
    const ran: string[] = [];
    const { finalPlan } = await run((redis) => [
      {
        name: 'first',
        execute: async () => {
          ran.push('first');
          redis.beforeNextWrite = () => hubCancels(redis);
          return { ok: true };
        },
      },
      {
        name: 'second',
        execute: async () => {
          ran.push('second');
          return { ok: true };
        },
      },
    ]);

    expect(ran).toEqual(['first']);
    expect(finalPlan?.status).toBe('cancelled');
    expect(finalPlan?.steps[0]).toMatchObject({ status: 'complete' });
    expect(finalPlan?.steps[1]?.status).toBe('pending');
  });

  it('keeps a cancel that lands between the failed write of a step and the rewind that recovers it', async () => {
    const ran: string[] = [];
    const { finalPlan } = await run((redis) => [
      {
        name: 'first',
        maxAttempts: 2,
        recovery: [{ rewindTo: 'first', description: 'run the step again' }],
        execute: async () => {
          ran.push('first');
          redis.beforeNextWrite = () => {
            redis.beforeNextWrite = () => hubCancels(redis);
          };
          throw new Error('step failed');
        },
      },
      {
        name: 'second',
        execute: async () => {
          ran.push('second');
          return { ok: true };
        },
      },
    ]);

    expect(ran).toEqual(['first']);
    expect(finalPlan?.status).toBe('cancelled');
    expect(finalPlan?.steps[0]).toMatchObject({ status: 'failed', attempt: 0 });
  });

  it('keeps a cancel that lands after the failed write of the last step, which has a recovery', async () => {
    const ran: string[] = [];
    const { finalPlan } = await run((redis) => [
      {
        name: 'first',
        execute: async () => {
          ran.push('first');
          return { ok: true };
        },
      },
      {
        name: 'last',
        maxAttempts: 2,
        recovery: [{ rewindTo: 'first', description: 'run the saga again' }],
        execute: async () => {
          ran.push('last');
          redis.beforeNextWrite = () => {
            redis.beforeNextWrite = () => hubCancels(redis);
          };
          throw new Error('step failed');
        },
      },
    ]);

    expect(ran).toEqual(['first', 'last']);
    expect(finalPlan?.status).toBe('cancelled');
    expect(finalPlan?.steps[1]).toMatchObject({ status: 'failed' });
  });
});

describe('failPlan and a hub cancel', () => {
  async function plannedManager() {
    const redis = memoryRedis();
    const manager = new PlanManagerService({ redisKeyPrefix: 't', defaultJobTtlSeconds: 60 }, redis, silent);
    await manager.createPlanFromSaga({
      planId: 'plan-cancel',
      deviceId: 'device-1',
      jobClass: 'demo',
      sagaDef: { name: 'demo', steps: [{ name: 'only', execute: async () => ({}) }] },
      queueName: 'lifecycle',
    });
    return { redis, manager };
  }

  it('leaves a cancelled plan cancelled when it fails the plan', async () => {
    const { redis, manager } = await plannedManager();
    hubCancels(redis);

    await manager.failPlan('plan-cancel', 'lock lost');

    expect((await manager.getPlan('plan-cancel'))?.status).toBe('cancelled');
  });

  it('leaves a cancel that lands during the write cancelled', async () => {
    const { redis, manager } = await plannedManager();
    redis.beforeNextWrite = () => hubCancels(redis);

    await manager.failPlan('plan-cancel', 'lock lost');

    const stored: unknown = JSON.parse(redis.store.get(PLAN_KEY) ?? '{}');
    expect(isRecord(stored) && stored.status).toBe('cancelled');
  });
});
