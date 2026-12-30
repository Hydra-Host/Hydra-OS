import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { defineSaga } from '../define-saga';
import { NotificationsService, type ResultsQueueProducer, type SagaLoggerLike } from '../notifications.service';
import { PlanManagerService, planHardwareTouched, type RedisLike } from '../plan-manager.service';
import { NonRetryableSagaError, SagaRunnerService } from '../saga-runner.service';
import { stepEffect, type SagaStepDef, type SagaStepEffect, type SagaSteps } from '../saga.types';
import { BUILTIN_SAGAS } from './builtin-sagas.fixture';

const silent: SagaLoggerLike = { info: () => undefined, warn: () => undefined, error: () => undefined };

interface Published {
  readonly stepName: string;
  readonly eventType: string;
  readonly hardwareTouched: boolean | undefined;
}

function memoryRedis(): RedisLike {
  const store = new Map<string, string>();
  return {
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
    async scan() {
      return [...store.keys()];
    },
  };
}

function recordingProducer(published: Published[]): ResultsQueueProducer {
  return {
    enqueueResult: async (args) => {
      published.push({ stepName: args.stepName, eventType: args.eventType, hardwareTouched: args.hardwareTouched });
      return true;
    },
    enqueueJobCompleted: async () => true,
  };
}

async function runSaga(steps: SagaStepDef[], metadata: Record<string, unknown> = {}) {
  const published: Published[] = [];
  const manager = new PlanManagerService({ redisKeyPrefix: 't', defaultJobTtlSeconds: 60 }, memoryRedis(), silent);
  const runner = new SagaRunnerService(manager, new NotificationsService(recordingProducer(published), silent), silent);
  const saga: SagaSteps = { name: 'demo', steps };
  await manager.createPlanFromSaga({
    planId: 'plan-ht',
    deviceId: 'device-1',
    jobClass: 'demo',
    sagaDef: saga,
    queueName: 'lifecycle',
    metadata: { saga_name: 'demo', ...metadata },
  });
  await runner.execute(saga, { planId: 'plan-ht', payload: {} });
  return { published, plan: await manager.getPlan('plan-ht') };
}

const ok = async () => ({ ok: true });
const refused = async () => {
  throw new Error('patch refused');
};

const refusedForGood = async () => {
  throw new NonRetryableSagaError('firmware image rejected');
};

const DECLARED_EFFECTS: ReadonlyArray<readonly [string, string, SagaStepEffect]> = [
  ['commission', 'disable_os_boot', 'mutating'],
  ['commission', 'wait_for_dhcp_offer', 'read'],
  ['commission', 'wait_for_ipxe_chain', 'read'],
  ['commission', 'wait_for_brokkr_live', 'read'],
  ['deprovision', 'disable_os_boot', 'mutating'],
  ['deprovision', 'wait_for_brokkr_live', 'read'],
  ['enrich_via_pxe', 'resolve_pxe_macs', 'read'],
  ['enrich_via_pxe', 'wait_for_dhcp_offer', 'read'],
  ['enrich_via_pxe', 'wait_for_ipxe_chain', 'read'],
  ['enrich_via_pxe', 'wait_for_live_contact', 'read'],
  ['inventory_collection', 'wait_for_brokkr_live', 'read'],
  ['power_on', 'wait_for_os', 'read'],
  ['provision', 'wait_for_dhcp_offer', 'read'],
  ['provision', 'wait_for_ipxe_chain', 'read'],
  ['provision', 'wait_for_brokkr_live', 'read'],
  ['provision', 'disable_os_boot', 'mutating'],
  ['provision', 'tee_config', 'mutating'],
  ['reboot', 'wait_for_os', 'read'],
];

const byKey = (a: readonly string[], b: readonly string[]) => a.join('/').localeCompare(b.join('/'));

describe('step effect and plan hardware_touched', () => {
  it('treats a step that declares no effect as mutating', () => {
    expect(stepEffect({})).toBe('mutating');
    expect(stepEffect({ effect: 'read' })).toBe('read');
  });

  it('keeps the effect a core saga step declares through defineSaga', () => {
    const saga = defineSaga({
      name: 'provision',
      payloadSchema: z.object({}),
      steps: [
        { name: 'wait_for_brokkr_live', effect: 'read', execute: ok },
        { name: 'tee_config', execute: ok },
      ],
    });

    expect(saga.steps.map((step) => stepEffect(step))).toEqual(['read', 'mutating']);
  });

  it('declares exactly the listed effects on the built core sagas', () => {
    const declared = BUILTIN_SAGAS.flatMap((saga) =>
      saga.steps.flatMap((step) => (step.effect === undefined ? [] : [[saga.name, step.name, step.effect]])),
    );

    expect(declared.sort(byKey)).toEqual([...DECLARED_EFFECTS].sort(byKey));
  });

  it('marks the plan touched when a mutating step starts and reports touched on both failures', async () => {
    const { published, plan } = await runSaga([
      { name: 'probe', effect: 'read', execute: ok },
      { name: 'write_bios', execute: refused },
    ]);

    expect(planHardwareTouched(plan)).toBe(true);
    expect(published.filter((event) => event.eventType === 'job_failed')).toEqual([
      { stepName: 'write_bios', eventType: 'job_failed', hardwareTouched: true },
      { stepName: '__plan__', eventType: 'job_failed', hardwareTouched: true },
    ]);
  });

  it('reports touched on a mutating step that fails with a non-retryable error', async () => {
    const { published } = await runSaga([{ name: 'write_bios', execute: refusedForGood }]);

    expect(published.filter((event) => event.eventType === 'job_failed')).toEqual([
      { stepName: 'write_bios', eventType: 'job_failed', hardwareTouched: true },
      { stepName: '__plan__', eventType: 'job_failed', hardwareTouched: true },
    ]);
  });

  it('reports untouched on a read step that fails with a non-retryable error', async () => {
    const { published } = await runSaga([{ name: 'probe', effect: 'read', execute: refusedForGood }]);

    expect(published.filter((event) => event.eventType === 'job_failed')).toEqual([
      { stepName: 'probe', eventType: 'job_failed', hardwareTouched: false },
      { stepName: '__plan__', eventType: 'job_failed', hardwareTouched: false },
    ]);
  });

  it('reports untouched when only read steps ran', async () => {
    const { published, plan } = await runSaga([{ name: 'probe', effect: 'read', execute: refused }]);

    expect(planHardwareTouched(plan)).toBe(false);
    expect(published.filter((event) => event.eventType === 'job_failed')).toEqual([
      { stepName: 'probe', eventType: 'job_failed', hardwareTouched: false },
      { stepName: '__plan__', eventType: 'job_failed', hardwareTouched: false },
    ]);
  });

  it('keeps touched across a resume whose persisted plan already records it', async () => {
    const { published } = await runSaga([{ name: 'probe', effect: 'read', execute: refused }], {
      hardware_touched: true,
    });

    expect(published.filter((event) => event.eventType === 'job_failed').map((event) => event.hardwareTouched)).toEqual(
      [true, true],
    );
  });
});
