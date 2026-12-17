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

function memoryRedis(): RedisLike & { readonly store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    store,
    async get(key: string) {
      return store.get(key) ?? null;
    },
    async set(key: string, value: string) {
      store.set(key, value);
      return 'OK';
    },
    async scan() {
      return [...store.keys()];
    },
  };
}

function hubCancels(redis: { readonly store: Map<string, string> }): void {
  const raw: unknown = JSON.parse(redis.store.get(PLAN_KEY) ?? '{}');
  if (!isRecord(raw)) throw new Error('plan-cancel is not persisted');
  redis.store.set(PLAN_KEY, JSON.stringify({ ...raw, status: 'cancelled', completed_at: 1_760_000_100 }));
}

async function run(stepsFor: (redis: { readonly store: Map<string, string> }) => SagaStepDef[]) {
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
});
