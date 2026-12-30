import { ENRICH_PLAN_TTL_S, isRecord } from '@repo/utils';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  PlanManagerService,
  RedisLike,
  deserializeLifecyclePlan,
  rewindStepsFrom,
  serializeLifecyclePlan,
  transitionPlanStep,
} from '../plan-manager.service';
import type { LifecyclePlan, LifecyclePlanStep } from '../plan.types';
import { registerSagaDef } from '../saga-registry';
import { JobStatus } from '../state.types';

type CacheOpName = 'get' | 'set' | 'setIfUnchanged';

interface CacheCall {
  op: CacheOpName;
  expected?: string | null;
  key?: string;
  value?: string;
  ex?: number;
}

interface ScriptedOp {
  op: CacheOpName;
  expectedArgs?: { key?: string; ex?: number; value?: string };
  returns?: unknown;
  raises?: Error;
}

interface CacheHandle {
  cache: RedisLike;
  calls: CacheCall[];
}

function makeScriptedCache(ops: ScriptedOp[]): CacheHandle {
  const calls: CacheCall[] = [];
  const remaining = [...ops];
  const next = (op: CacheOpName): ScriptedOp => {
    const scripted = remaining.shift();
    if (!scripted) throw new Error(`scripted cache ops exhausted but cache.${op} was called`);
    if (scripted.op !== op) {
      throw new Error(`scripted cache op mismatch: expected ${scripted.op}, got ${op}`);
    }
    return scripted;
  };
  const cache: RedisLike = {
    async get(key: string): Promise<string | Buffer | null> {
      const scripted = next('get');
      if (scripted.expectedArgs?.key !== undefined) {
        expect(key).toBe(scripted.expectedArgs.key);
      }
      calls.push({ op: 'get', key });
      if (scripted.raises) throw scripted.raises;
      return scripted.returns as string | Buffer | null;
    },
    async set(key: string, value: string, opts?: { ex?: number }): Promise<unknown> {
      const scripted = next('set');
      if (scripted.expectedArgs?.key !== undefined) {
        expect(key).toBe(scripted.expectedArgs.key);
      }
      if (scripted.expectedArgs?.ex !== undefined) {
        expect(opts?.ex).toBe(scripted.expectedArgs.ex);
      }
      if (scripted.expectedArgs?.value !== undefined) {
        expect(value).toBe(scripted.expectedArgs.value);
      }
      calls.push({ op: 'set', key, value, ex: opts?.ex });
      if (scripted.raises) throw scripted.raises;
      return scripted.returns;
    },
    async setIfUnchanged(key: string, expected: string | null, value: string, opts: { ex: number }): Promise<boolean> {
      const scripted = next('setIfUnchanged');
      if (scripted.expectedArgs?.key !== undefined) {
        expect(key).toBe(scripted.expectedArgs.key);
      }
      if (scripted.expectedArgs?.ex !== undefined) {
        expect(opts.ex).toBe(scripted.expectedArgs.ex);
      }
      calls.push({ op: 'setIfUnchanged', key, expected, value, ex: opts.ex });
      if (scripted.raises) throw scripted.raises;
      return scripted.returns !== false;
    },
    async scan(): Promise<string[]> {
      return [];
    },
  };
  return { cache, calls };
}

function buildStep(name: string, overrides: Partial<LifecyclePlanStep> = {}): LifecyclePlanStep {
  return {
    step_name: name,
    operation: name,
    status: JobStatus.PENDING,
    created_at: 0,
    started_at: null,
    completed_at: null,
    error: null,
    result: null,
    job_id: null,
    queue_name: null,
    attempt: 0,
    ...overrides,
  };
}

function buildPlan(steps: LifecyclePlanStep[], overrides: Partial<LifecyclePlan> = {}): LifecyclePlan {
  return {
    plan_id: 'plan-1',
    device_id: 42,
    job_class: 'lifecycle',
    status: JobStatus.PENDING,
    created_at: 0,
    started_at: null,
    completed_at: null,
    error: null,
    metadata: {},
    steps,
    ...overrides,
  };
}

function parsePlan(json: string): LifecyclePlan {
  const parsed: unknown = JSON.parse(json);
  if (!isRecord(parsed)) throw new Error('expected serialized lifecycle plan');
  return deserializeLifecyclePlan(parsed);
}

const PREFIX = 'bridge';
const DEFAULT_TTL = 7200;
const KEY = `${PREFIX}:plan:plan-1`;

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function makeManager(redis: RedisLike, plan_ttl = DEFAULT_TTL): PlanManagerService {
  return new PlanManagerService({ redisKeyPrefix: PREFIX, defaultJobTtlSeconds: plan_ttl }, redis, silentLogger);
}

describe('plan-manager Pattern B: persist + retrieve round trip', () => {
  it('createPlanFromSaga then getPlan: set then get', async () => {
    const serialized = JSON.stringify(
      serializeLifecyclePlan(
        buildPlan([
          buildStep('validate', { status: JobStatus.COMPLETED }),
          buildStep('provision', { status: JobStatus.RUNNING }),
        ]),
      ),
    );

    const ops: ScriptedOp[] = [
      { op: 'set', returns: 'OK' },
      { op: 'get', returns: serialized },
    ];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache);

    const knownPlan = parsePlan(serialized);
    await manager.createPlanFromSaga({
      planId: knownPlan.plan_id,
      deviceId: knownPlan.device_id,
      jobClass: knownPlan.job_class,
      sagaDef: { name: 'irrelevant', steps: [] },
    });
    const retrieved = await manager.getPlan(knownPlan.plan_id);

    expect(retrieved).not.toBeNull();
    expect(retrieved?.plan_id).toBe('plan-1');
    expect(retrieved?.steps.map((s) => s.step_name)).toEqual(['validate', 'provision']);
    expect(retrieved?.steps.map((s) => s.status)).toEqual([JobStatus.COMPLETED, JobStatus.RUNNING]);
    expect(calls.map((c) => c.op)).toEqual(['set', 'get']);
  });
});

describe('plan-manager Pattern B: TTL overrides', () => {
  it('uses device_health_check 60s override', async () => {
    const ops: ScriptedOp[] = [{ op: 'set', expectedArgs: { ex: 60, key: KEY }, returns: 'OK' }];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache);

    await manager.createPlanFromSaga({
      planId: 'plan-1',
      deviceId: 42,
      jobClass: 'device_health_check',
      sagaDef: { name: 'hc', steps: [{ name: 'ping', execute: async () => ({}) }] },
    });

    expect(calls[0].ex).toBe(60);
  });

  it('uses inventory_collection 3300s override', async () => {
    const ops: ScriptedOp[] = [{ op: 'set', expectedArgs: { ex: 3300 }, returns: 'OK' }];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache);

    await manager.createPlanFromSaga({
      planId: 'plan-1',
      deviceId: 42,
      jobClass: 'inventory_collection',
      sagaDef: { name: 'inv', steps: [{ name: 'scan', execute: async () => ({}) }] },
    });

    expect(calls[0].ex).toBe(3300);
  });

  it('uses the shared boot budget for the enrich_via_pxe plan ttl', async () => {
    const ops: ScriptedOp[] = [{ op: 'set', expectedArgs: { ex: ENRICH_PLAN_TTL_S }, returns: 'OK' }];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache);

    await manager.createPlanFromSaga({
      planId: 'plan-1',
      deviceId: 42,
      jobClass: 'enrich_via_pxe',
      sagaDef: { name: 'enrich', steps: [{ name: 'boot', execute: async () => ({}) }] },
    });

    expect(calls[0].ex).toBe(ENRICH_PLAN_TTL_S);
    expect(ENRICH_PLAN_TTL_S).toBe(960);
  });

  it('falls back to default plan_ttl for unknown job class', async () => {
    const ops: ScriptedOp[] = [{ op: 'set', expectedArgs: { ex: 1234 }, returns: 'OK' }];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache, 1234);

    await manager.createPlanFromSaga({
      planId: 'plan-1',
      deviceId: 42,
      jobClass: 'some_brand_new_class',
      sagaDef: { name: 'x', steps: [{ name: 'op', execute: async () => ({}) }] },
    });

    expect(calls[0].ex).toBe(1234);
  });
});

describe('plan-manager Pattern B: redis is required', () => {
  it('throws when constructed without a RedisLike client', () => {
    expect(
      () => new PlanManagerService({ redisKeyPrefix: PREFIX, defaultJobTtlSeconds: DEFAULT_TTL }, null, silentLogger),
    ).toThrow(/PlanManagerService requires a RedisLike client/);
  });
});

describe('plan-manager Pattern B: cache call ordering', () => {
  it('updateStepStatus: get then setIfUnchanged against the read value, persisted blob reflects transition', async () => {
    const initial = buildPlan([buildStep('validate'), buildStep('provision')]);
    const initialJson = JSON.stringify(serializeLifecyclePlan(initial));

    const ops: ScriptedOp[] = [
      { op: 'get', returns: initialJson },
      { op: 'setIfUnchanged', returns: true },
    ];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache);

    await manager.updateStepStatus({
      planId: initial.plan_id,
      stepName: 'validate',
      status: JobStatus.COMPLETED,
      result: { validated: true },
    });

    expect(calls.map((c) => c.op)).toEqual(['get', 'setIfUnchanged']);

    const setCall = calls[1];
    expect(setCall.expected).toBe(initialJson);
    const persisted = JSON.parse(setCall.value as string) as {
      steps: Array<{ step_name: string; status: string; result: unknown }>;
    };
    const validate = persisted.steps.find((s) => s.step_name === 'validate');
    expect(validate?.status).toBe(JobStatus.COMPLETED);
    expect(validate?.result).toEqual({ validated: true });
  });

  it('rewindPlan: get then setIfUnchanged, attempt incremented and status RUNNING', async () => {
    const initial = buildPlan(
      [
        buildStep('wipe', { status: JobStatus.COMPLETED }),
        buildStep('install', { status: JobStatus.FAILED, attempt: 0 }),
      ],
      { status: JobStatus.FAILED },
    );
    const initialJson = JSON.stringify(serializeLifecyclePlan(initial));

    const ops: ScriptedOp[] = [
      { op: 'get', returns: initialJson },
      { op: 'setIfUnchanged', returns: true },
    ];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache);

    const rewound = await manager.rewindPlan({
      planId: initial.plan_id,
      rewindTo: 'wipe',
      failedStep: 'install',
    });

    expect(rewound).not.toBeNull();
    expect(calls.map((c) => c.op)).toEqual(['get', 'setIfUnchanged']);
    const install = rewound?.steps.find((s) => s.step_name === 'install');
    expect(install?.attempt).toBe(1);
    expect(install?.status).toBe(JobStatus.PENDING);
  });

  it('corrupt Redis payload: warns and falls back to in-memory copy', async () => {
    const plan = buildPlan([buildStep('op')]);
    const ops: ScriptedOp[] = [{ op: 'get', returns: '{not-json' }];
    const { cache, calls } = makeScriptedCache(ops);

    const warns: string[] = [];
    const manager = new PlanManagerService({ redisKeyPrefix: PREFIX, defaultJobTtlSeconds: DEFAULT_TTL }, cache, {
      info: () => undefined,
      warn: (m) => warns.push(m),
      error: () => undefined,
    });
    (manager as unknown as { plans: Map<string, LifecyclePlan> }).plans.set(plan.plan_id, plan);

    const retrieved = await manager.getPlan(plan.plan_id);

    expect(retrieved).toBe(plan);
    expect(calls.map((c) => c.op)).toEqual(['get']);
    expect(warns.length).toBe(1);
    expect(warns[0]).toContain('Failed to decode lifecycle plan');
  });

  it('Redis miss: returns in-memory copy', async () => {
    const plan = buildPlan([buildStep('op')]);
    const ops: ScriptedOp[] = [{ op: 'get', returns: null }];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache);
    (manager as unknown as { plans: Map<string, LifecyclePlan> }).plans.set(plan.plan_id, plan);

    const retrieved = await manager.getPlan(plan.plan_id);
    expect(retrieved).toBe(plan);
    expect(calls.map((c) => c.op)).toEqual(['get']);
  });

  it('persist warns on Redis set failure but keeps in-memory mirror', async () => {
    const ops: ScriptedOp[] = [{ op: 'set', raises: new Error('boom') }];
    const { cache, calls } = makeScriptedCache(ops);

    const warns: string[] = [];
    const manager = new PlanManagerService({ redisKeyPrefix: PREFIX, defaultJobTtlSeconds: DEFAULT_TTL }, cache, {
      info: () => undefined,
      warn: (m) => warns.push(m),
      error: () => undefined,
    });

    const plan = await manager.createPlanFromSaga({
      planId: 'plan-1',
      deviceId: 42,
      jobClass: 'lifecycle',
      sagaDef: { name: 's', steps: [{ name: 'op', execute: async () => ({}) }] },
    });

    expect(calls.map((c) => c.op)).toEqual(['set']);
    expect(warns.length).toBe(1);
    expect(warns[0]).toContain('Failed to persist lifecycle plan');
    const internal = manager as unknown as { plans: Map<string, LifecyclePlan> };
    expect(internal.plans.get(plan.plan_id)?.plan_id).toBe('plan-1');
  });
});

describe('PlanManagerService.failPlan', () => {
  it('does nothing when the plan is missing', async () => {
    const { cache, calls } = makeScriptedCache([{ op: 'get', returns: null }]);
    const manager = makeManager(cache);

    await manager.failPlan('missing-plan', 'lock lost');

    expect(calls.map((call) => call.op)).toEqual(['get']);
  });

  it('persists a terminal failure and cancels all non-terminal steps while preserving terminal steps', async () => {
    const terminalSteps = [
      buildStep('complete', {
        status: JobStatus.COMPLETED,
        created_at: 1,
        started_at: 2,
        completed_at: 3,
        result: { ok: true },
      }),
      buildStep('failed', {
        status: JobStatus.FAILED,
        created_at: 1,
        started_at: 4,
        completed_at: 5,
        error: 'existing failure',
      }),
      buildStep('cancelled', {
        status: JobStatus.CANCELLED,
        created_at: 1,
        completed_at: 6,
        error: 'existing cancellation',
      }),
    ];
    const initial = buildPlan(
      [
        buildStep('pending'),
        buildStep('running', { status: JobStatus.RUNNING, started_at: 7 }),
        buildStep('blocked', { status: JobStatus.BLOCKED }),
        ...terminalSteps,
      ],
      { status: JobStatus.BLOCKED, started_at: 7 },
    );
    const ops: ScriptedOp[] = [
      { op: 'get', returns: JSON.stringify(serializeLifecyclePlan(initial)) },
      { op: 'setIfUnchanged', returns: true },
    ];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache);
    const before = Date.now() / 1000;

    await manager.failPlan(initial.plan_id, 'device lock lost');

    const after = Date.now() / 1000;
    expect(calls.map((call) => call.op)).toEqual(['get', 'setIfUnchanged']);
    const persisted = parsePlan(calls[1].value ?? '{}');
    expect(persisted.status).toBe(JobStatus.FAILED);
    expect(persisted.error).toBe('device lock lost');
    expect(persisted.completed_at).toBeGreaterThanOrEqual(before);
    expect(persisted.completed_at).toBeLessThanOrEqual(after);
    const cancelledSteps = persisted.steps.slice(0, 3);
    expect(cancelledSteps.map((step) => step.status)).toEqual([
      JobStatus.CANCELLED,
      JobStatus.CANCELLED,
      JobStatus.CANCELLED,
    ]);
    expect(cancelledSteps.every((step) => step.completed_at !== null && step.completed_at >= before)).toBe(true);
    expect(cancelledSteps.every((step) => step.completed_at !== null && step.completed_at <= after)).toBe(true);
    expect(persisted.steps.slice(3)).toEqual(terminalSteps);
  });
});

describe('plan-manager Pattern B: in-memory cache is bounded', () => {
  it('caps the in-memory map size across many distinct plan_ids', async () => {
    const PLAN_COUNT = 12_000;
    const ops: ScriptedOp[] = Array.from({ length: PLAN_COUNT }, () => ({ op: 'set', returns: 'OK' }));
    const { cache } = makeScriptedCache(ops);
    const manager = makeManager(cache);

    for (let i = 0; i < PLAN_COUNT; i++) {
      await manager.createPlanFromSaga({
        planId: `plan-${i}`,
        deviceId: i,
        jobClass: 'lifecycle',
        sagaDef: { name: 's', steps: [{ name: 'op', execute: async () => ({}) }] },
      });
    }

    const internal = manager as unknown as { plans: { size: number; get(id: string): unknown } };
    expect(internal.plans.size).toBeLessThanOrEqual(5000);
    expect(internal.plans.get(`plan-${PLAN_COUNT - 1}`)).not.toBeUndefined();
    expect(internal.plans.get('plan-0')).toBeUndefined();
  });

  it('cold lookup (evicted from cache) still resolves from Redis', async () => {
    const plan = buildPlan([buildStep('op')], { plan_id: 'cold-plan' });
    const serialized = JSON.stringify(serializeLifecyclePlan(plan));
    const ops: ScriptedOp[] = [{ op: 'get', returns: serialized }];
    const { cache, calls } = makeScriptedCache(ops);
    const manager = makeManager(cache);

    const retrieved = await manager.getPlan('cold-plan');

    expect(retrieved).not.toBeNull();
    expect(retrieved?.plan_id).toBe('cold-plan');
    expect(calls.map((c) => c.op)).toEqual(['get']);
  });
});

describe('transitionPlanStep: unknown step is a no-op', () => {
  it('returns the plan unchanged when stepName matches no step', () => {
    const plan = buildPlan(
      [
        buildStep('validate', { status: JobStatus.COMPLETED, started_at: 1, completed_at: 2 }),
        buildStep('provision', { status: JobStatus.RUNNING, started_at: 3 }),
      ],
      {
        status: JobStatus.PENDING,
        started_at: 10,
        completed_at: 20,
        error: 'pre-existing error',
      },
    );

    const result = transitionPlanStep(plan, {
      stepName: 'does-not-exist',
      status: JobStatus.COMPLETED,
      error: 'should be ignored',
      now: 9999,
    });

    expect(result).toBe(plan);
    expect(result.status).toBe(JobStatus.PENDING);
    expect(result.started_at).toBe(10);
    expect(result.completed_at).toBe(20);
    expect(result.error).toBe('pre-existing error');
    expect(result.steps).toBe(plan.steps);
    expect(result.steps.map((s) => s.status)).toEqual([JobStatus.COMPLETED, JobStatus.RUNNING]);
  });

  it('still transitions a matching step (happy path unchanged)', () => {
    const plan = buildPlan([buildStep('validate'), buildStep('provision')]);

    const result = transitionPlanStep(plan, {
      stepName: 'validate',
      status: JobStatus.COMPLETED,
      now: 100,
    });

    expect(result).not.toBe(plan);
    const validate = result.steps.find((s) => s.step_name === 'validate');
    expect(validate?.status).toBe(JobStatus.COMPLETED);
  });
});

describe('transitionPlanStep: a hub-cancelled plan stays cancelled', () => {
  it('keeps the plan status and completed_at when the step in flight completes', () => {
    const plan = buildPlan(
      [buildStep('power_off', { status: JobStatus.RUNNING, started_at: 10 }), buildStep('power_on')],
      { status: JobStatus.CANCELLED, started_at: 10, completed_at: 30 },
    );

    const result = transitionPlanStep(plan, { stepName: 'power_off', status: JobStatus.COMPLETED, now: 40 });

    expect(result.status).toBe(JobStatus.CANCELLED);
    expect(result.completed_at).toBe(30);
    expect(result.steps.map((s) => s.status)).toEqual([JobStatus.COMPLETED, JobStatus.PENDING]);
  });
});

describe('rewindStepsFrom: a hub-cancelled plan stays cancelled', () => {
  const steps = () => [
    buildStep('power_off', { status: JobStatus.COMPLETED, started_at: 10, completed_at: 20 }),
    buildStep('power_on', { status: JobStatus.FAILED, started_at: 20, completed_at: 25, error: 'bmc refused' }),
  ];

  it('returns a cancelled plan unchanged', () => {
    const plan = buildPlan(steps(), { status: JobStatus.CANCELLED, started_at: 10, completed_at: 30 });

    expect(rewindStepsFrom(plan, { rewindTo: 'power_off', failedStep: 'power_on' })).toBe(plan);
  });

  it('rewinds the same steps of a plan that is not cancelled', () => {
    const plan = buildPlan(steps(), { status: JobStatus.FAILED, started_at: 10, completed_at: 25 });

    const result = rewindStepsFrom(plan, { rewindTo: 'power_off', failedStep: 'power_on' });

    expect(result.status).toBe(JobStatus.RUNNING);
    expect(result.steps.map((s) => s.status)).toEqual([JobStatus.PENDING, JobStatus.PENDING]);
  });
});

describe('plan-manager Pattern B: serialize round-trip', () => {
  it('serialize -> JSON -> deserialize -> serialize is stable', () => {
    const plan = buildPlan(
      [
        buildStep('a', { status: JobStatus.COMPLETED, attempt: 2, created_at: 500 }),
        buildStep('b', { status: JobStatus.RUNNING, started_at: 100, created_at: 500 }),
      ],
      {
        status: JobStatus.RUNNING,
        created_at: 1000,
        metadata: { saga_name: 'provision' },
      },
    );

    const json = JSON.stringify(serializeLifecyclePlan(plan));
    const reparsed = parsePlan(json);
    const json2 = JSON.stringify(serializeLifecyclePlan(reparsed));
    expect(json2).toBe(json);
  });
});

describe('plan-manager persistInitialPlan: zctrl-local durability gate', () => {
  const SAGA = 'test_zctrl_local_saga';
  registerSagaDef({
    name: SAGA,
    payloadSchema: z.record(z.unknown()),
    steps: [{ name: 'step_one', operation: 'Step one', execute: async () => ({}) }],
  });

  it('returns false and touches Redis not at all for an unknown saga', async () => {
    const { cache, calls } = makeScriptedCache([]);

    expect(await makeManager(cache).persistInitialPlan('plan-1', 'no_such_saga', 42, 'q')).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('returns true without a second write when the plan is already persisted', async () => {
    const existing = JSON.stringify(serializeLifecyclePlan(buildPlan([buildStep('step_one')])));
    const { cache, calls } = makeScriptedCache([{ op: 'get', expectedArgs: { key: KEY }, returns: existing }]);

    expect(await makeManager(cache).persistInitialPlan('plan-1', SAGA, 42, 'q')).toBe(true);
    expect(calls.filter((c) => c.op === 'set')).toHaveLength(0);
  });

  it('writes the plan and confirms the key is readable back', async () => {
    const { cache, calls } = makeScriptedCache([
      { op: 'get', expectedArgs: { key: KEY }, returns: null },
      { op: 'set', expectedArgs: { key: KEY } },
      { op: 'get', expectedArgs: { key: KEY }, returns: '{"plan_id":"plan-1"}' },
    ]);

    expect(await makeManager(cache).persistInitialPlan('plan-1', SAGA, 42, 'q')).toBe(true);
    expect(calls.map((c) => c.op)).toEqual(['get', 'set', 'get']);
  });

  // The whole point of the gate: persistPlan swallows the write error and getPlan would
  // still succeed off the in-memory copy, so only a direct read-back catches this.
  it('returns false when the Redis write fails, so the caller skips the enqueue', async () => {
    const { cache } = makeScriptedCache([
      { op: 'get', expectedArgs: { key: KEY }, returns: null },
      { op: 'set', raises: new Error('redis down') },
      { op: 'get', expectedArgs: { key: KEY }, returns: null },
    ]);

    expect(await makeManager(cache).persistInitialPlan('plan-1', SAGA, 42, 'q')).toBe(false);
  });
});

describe('plan writes are conditional and retried from a fresh read', () => {
  const planJson = (status: JobStatus, stepStatus: JobStatus = JobStatus.PENDING) =>
    JSON.stringify(serializeLifecyclePlan(buildPlan([buildStep('validate', { status: stepStatus })], { status })));

  it('re-reads and re-applies the change after a refused write', async () => {
    const first = planJson(JobStatus.PENDING);
    const second = planJson(JobStatus.CANCELLED);
    const { cache, calls } = makeScriptedCache([
      { op: 'get', returns: first },
      { op: 'setIfUnchanged', returns: false },
      { op: 'get', returns: second },
      { op: 'setIfUnchanged', returns: true },
    ]);

    await makeManager(cache).updateStepStatus({
      planId: 'plan-1',
      stepName: 'validate',
      status: JobStatus.COMPLETED,
    });

    expect(calls.map((call) => call.op)).toEqual(['get', 'setIfUnchanged', 'get', 'setIfUnchanged']);
    expect(calls[1]?.expected).toBe(first);
    expect(calls[3]?.expected).toBe(second);
    expect(parsePlan(calls[3]?.value ?? '{}').status).toBe(JobStatus.CANCELLED);
  });

  it('gives up after a bounded number of refused writes and never writes unconditionally', async () => {
    const raw = planJson(JobStatus.PENDING);
    const errors: string[] = [];
    const ops: ScriptedOp[] = [];
    for (let i = 0; i < 5; i++) ops.push({ op: 'get', returns: raw }, { op: 'setIfUnchanged', returns: false });
    const { cache, calls } = makeScriptedCache(ops);
    const manager = new PlanManagerService({ redisKeyPrefix: PREFIX, defaultJobTtlSeconds: DEFAULT_TTL }, cache, {
      info: () => undefined,
      warn: () => undefined,
      error: (message) => errors.push(message),
    });

    await manager.updateStepStatus({ planId: 'plan-1', stepName: 'validate', status: JobStatus.COMPLETED });

    expect(calls.filter((call) => call.op === 'setIfUnchanged')).toHaveLength(5);
    expect(calls.some((call) => call.op === 'set')).toBe(false);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Gave up writing lifecycle plan plan-1');
  });

  it('rewindPlan returns null when it gave up and the plan it wrote otherwise', async () => {
    const raw = JSON.stringify(
      serializeLifecyclePlan(
        buildPlan(
          [buildStep('wipe', { status: JobStatus.COMPLETED }), buildStep('install', { status: JobStatus.FAILED })],
          { status: JobStatus.FAILED },
        ),
      ),
    );
    const ops: ScriptedOp[] = [];
    for (let i = 0; i < 5; i++) ops.push({ op: 'get', returns: raw }, { op: 'setIfUnchanged', returns: false });
    const { cache } = makeScriptedCache(ops);

    const rewound = await makeManager(cache).rewindPlan({ planId: 'plan-1', rewindTo: 'wipe', failedStep: 'install' });

    expect(rewound).toBeNull();
  });

  it('keeps the changed plan in memory and warns when the conditional write itself fails', async () => {
    const raw = JSON.stringify(
      serializeLifecyclePlan(
        buildPlan(
          [buildStep('wipe', { status: JobStatus.COMPLETED }), buildStep('install', { status: JobStatus.FAILED })],
          { status: JobStatus.FAILED },
        ),
      ),
    );
    const warnings: string[] = [];
    const { cache, calls } = makeScriptedCache([
      { op: 'get', returns: raw },
      { op: 'setIfUnchanged', raises: new Error('down') },
      { op: 'get', returns: null },
    ]);
    const manager = new PlanManagerService({ redisKeyPrefix: PREFIX, defaultJobTtlSeconds: DEFAULT_TTL }, cache, {
      info: () => undefined,
      warn: (message) => warnings.push(message),
      error: () => undefined,
    });

    const rewound = await manager.rewindPlan({ planId: 'plan-1', rewindTo: 'wipe', failedStep: 'install' });

    const install = rewound?.steps.find((step) => step.step_name === 'install');
    expect(install?.attempt).toBe(1);
    expect(install?.status).toBe(JobStatus.PENDING);
    expect(calls.map((call) => call.op)).toEqual(['get', 'setIfUnchanged']);
    expect(warnings.filter((message) => message.includes('Failed to persist lifecycle plan plan-1'))).toHaveLength(1);
    expect(await manager.getPlan('plan-1')).toEqual(rewound);
  });

  it('rewindPlan counts one attempt when the reply of an applied write was lost and the write is replayed', async () => {
    const stored = new Map<string, string>([
      [
        KEY,
        JSON.stringify(
          serializeLifecyclePlan(
            buildPlan(
              [buildStep('wipe', { status: JobStatus.COMPLETED }), buildStep('install', { status: JobStatus.FAILED })],
              { status: JobStatus.FAILED },
            ),
          ),
        ),
      ],
    ]);
    let replies = 0;
    const cache: RedisLike = {
      async get(key) {
        return stored.get(key) ?? null;
      },
      async set(key, value) {
        stored.set(key, value);
        return 'OK';
      },
      async setIfUnchanged(key, expected, value) {
        if (stored.get(key) !== expected) return false;
        stored.set(key, value);
        return replies++ !== 0;
      },
      async scan() {
        return [];
      },
    };

    const rewound = await makeManager(cache).rewindPlan({ planId: 'plan-1', rewindTo: 'wipe', failedStep: 'install' });

    expect(rewound?.steps.find((step) => step.step_name === 'install')?.attempt).toBe(1);
    expect(parsePlan(stored.get(KEY) ?? '{}').steps.find((step) => step.step_name === 'install')?.attempt).toBe(1);
  });

  it('writes a plan that exists only in memory only if the key is still absent', async () => {
    const { cache, calls } = makeScriptedCache([
      { op: 'set', returns: 'OK' },
      { op: 'get', returns: null },
      { op: 'setIfUnchanged', returns: true },
    ]);
    const manager = makeManager(cache);
    await manager.createPlanFromSaga({
      planId: 'plan-1',
      deviceId: 42,
      jobClass: 'lifecycle',
      sagaDef: { name: 's', steps: [{ name: 'op', execute: async () => ({}) }] },
    });

    await manager.updateStepStatus({ planId: 'plan-1', stepName: 'op', status: JobStatus.RUNNING });

    expect(calls[2]).toMatchObject({ op: 'setIfUnchanged', expected: null });
  });
});
