import { describe, expect, it } from 'vitest';

import { NotificationsService, type ResultsQueueProducer, type SagaLoggerLike } from '../notifications.service';
import { PLAN_FORMAT } from '../plan-format';
import {
  PlanManagerService,
  deserializeLifecyclePlan,
  serializeLifecyclePlan,
  type RedisLike,
} from '../plan-manager.service';
import { SagaRunnerService } from '../saga-runner.service';
import type { SagaSteps } from '../saga.types';

const silent: SagaLoggerLike = { info: () => undefined, warn: () => undefined, error: () => undefined };

const acceptingProducer: ResultsQueueProducer = {
  enqueueResult: async () => true,
  enqueueJobCompleted: async () => true,
};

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
    async setIfUnchanged(key: string, expected: string | null, value: string) {
      if ((store.get(key) ?? null) !== expected) return false;
      store.set(key, value);
      return true;
    },
    async scan(pattern: string) {
      const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
      return [...store.keys()].filter((key) => key.startsWith(prefix));
    },
  };
}

function newerZctrlPlan(): Record<string, unknown> {
  return {
    plan_id: 'plan-mixed',
    device_id: 'device-1',
    job_class: 'demo',
    status: 'running',
    created_at: 1_760_000_000,
    started_at: 1_760_000_001,
    completed_at: null,
    error: null,
    metadata: { saga_name: 'demo' },
    future_fact: { source: 'newer-zctrl' },
    steps: [
      {
        step_name: 'first',
        operation: 'First',
        status: 'complete',
        created_at: 1_760_000_000,
        started_at: 1_760_000_001,
        completed_at: 1_760_000_002,
        error: null,
        result: { ok: true },
        job_id: null,
        queue_name: 'lifecycle',
        attempt: 0,
        checkpoint: { marker: 'posted' },
      },
      {
        step_name: 'second',
        operation: 'Second',
        status: 'pending',
        created_at: 1_760_000_000,
        started_at: null,
        completed_at: null,
        error: null,
        result: null,
        job_id: null,
        queue_name: 'lifecycle',
        attempt: 0,
        checkpoint: { marker: 'none' },
      },
    ],
  };
}

function olderZctrlPlan(): Record<string, unknown> {
  const plan = newerZctrlPlan();
  return {
    plan_id: plan.plan_id,
    device_id: plan.device_id,
    job_class: plan.job_class,
    status: plan.status,
    created_at: plan.created_at,
    started_at: plan.started_at,
    completed_at: plan.completed_at,
    error: plan.error,
    metadata: plan.metadata,
    steps: [],
  };
}

describe('lifecycle plan format', () => {
  it('names plan format 1', () => {
    expect(PLAN_FORMAT).toBe(1);
  });

  it('round-trips unknown plan and step fields unchanged', () => {
    const raw = newerZctrlPlan();

    expect(serializeLifecyclePlan(deserializeLifecyclePlan(raw))).toEqual(raw);
  });

  it('adds no field to a plan an older zone controller wrote', () => {
    const plan = deserializeLifecyclePlan(olderZctrlPlan());

    expect(plan.extraFields).toBeUndefined();
    expect(Object.keys(serializeLifecyclePlan(plan)).sort()).toEqual(
      [
        'completed_at',
        'created_at',
        'device_id',
        'error',
        'job_class',
        'metadata',
        'plan_id',
        'started_at',
        'status',
        'steps',
      ].sort(),
    );
  });

  it('deserializes a non-object metadata value to an empty record', () => {
    expect(deserializeLifecyclePlan({ ...olderZctrlPlan(), metadata: 'not-a-record' }).metadata).toEqual({});
  });

  it('keeps the encrypted result of a step when no encryptor is configured', async () => {
    const redis = memoryRedis();
    const raw = olderZctrlPlan();
    redis.store.set(
      't:plan:plan-mixed',
      JSON.stringify({
        ...raw,
        steps: [
          {
            step_name: 'first',
            operation: 'First',
            status: 'complete',
            created_at: 1_760_000_000,
            started_at: 1_760_000_001,
            completed_at: 1_760_000_002,
            error: null,
            result: null,
            job_id: null,
            queue_name: 'lifecycle',
            attempt: 0,
            _enc_result: 'ciphertext',
          },
        ],
      }),
    );
    const manager = new PlanManagerService({ redisKeyPrefix: 't', defaultJobTtlSeconds: 60 }, redis, silent);

    await manager.failPlan('plan-mixed', 'stopped');

    const stored: unknown = JSON.parse(redis.store.get('t:plan:plan-mixed') ?? '{}');
    expect(stored).toMatchObject({
      status: 'failed',
      steps: [{ step_name: 'first', result: null, _enc_result: 'ciphertext' }],
    });
  });

  it('resumes a plan a newer zone controller persisted and keeps its unknown plan and step fields', async () => {
    const redis = memoryRedis();
    redis.store.set('t:plan:plan-mixed', JSON.stringify(newerZctrlPlan()));
    const manager = new PlanManagerService({ redisKeyPrefix: 't', defaultJobTtlSeconds: 60 }, redis, silent);
    const runner = new SagaRunnerService(manager, new NotificationsService(acceptingProducer, silent), silent);
    const ran: string[] = [];
    const saga: SagaSteps = {
      name: 'demo',
      steps: [
        {
          name: 'first',
          operation: 'First',
          execute: async () => {
            ran.push('first');
            return { ok: true };
          },
        },
        {
          name: 'second',
          operation: 'Second',
          execute: async () => {
            ran.push('second');
            return { ok: true };
          },
        },
      ],
    };

    const finalPlan = await runner.execute(saga, { planId: 'plan-mixed', payload: {} });

    expect(ran).toEqual(['second']);
    expect(finalPlan?.status).toBe('complete');
    const stored: unknown = JSON.parse(redis.store.get('t:plan:plan-mixed') ?? '{}');
    expect(stored).toMatchObject({
      future_fact: { source: 'newer-zctrl' },
      steps: [
        { step_name: 'first', status: 'complete', checkpoint: { marker: 'posted' } },
        { step_name: 'second', status: 'complete', checkpoint: { marker: 'none' } },
      ],
    });
  });
});
