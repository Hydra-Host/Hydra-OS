import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { UnknownSagaWorkflow } from '../bullmq.types.js';
import type { ProcessableJob } from '../handlers.service.js';
import { SagaJobHandler, type SagaCooldownClearer, type SagaDefProvider } from '../saga.handler.js';

const PLUGIN_SAGA = 'plugin:ufm:ib_partition_apply';
const CORE_SAGA = 'provision';

function makeJob(sagaName: string, payload: Record<string, unknown>): ProcessableJob<Record<string, unknown>> {
  return {
    id: 'job-1',
    name: 'saga.run',
    data: { plan_id: 'plan-1', saga_name: sagaName, payload },
    queue: { name: 'lifecycle' },
    scripts: { moveToDelayed: async () => {} },
  };
}

function makeHandler(sagaProvider: SagaDefProvider, cooldownClearer: SagaCooldownClearer): SagaJobHandler {
  return new SagaJobHandler(
    {
      acquireLock: async () => 'token-1',
      releaseLock: async () => true,
      renewLockIfOwner: async () => true,
    },
    {
      start: async () => {},
      getPlan: async () => null,
      failPlan: async () => {},
      createPlanFromSaga: async () => ({}),
      backfillOriginalPayload: async () => {},
    },
    { execute: async () => ({ status: 'completed' }) },
    sagaProvider,
    { bullmqQueueName: 'lifecycle', deviceLockTimeoutSeconds: 60, deviceLockRenewIntervalSeconds: 20 },
    cooldownClearer,
    { debug: async () => {}, info: async () => {}, warning: async () => {}, error: async () => {} },
  );
}

const registered: SagaDefProvider = {
  getSagaDef: (name) => ({ name, payloadSchema: z.record(z.unknown()), steps: [] }),
};
const strict: SagaDefProvider = {
  getSagaDef: (name) => ({ name, payloadSchema: z.object({ device_id: z.string() }).strict(), steps: [] }),
};
const unregistered: SagaDefProvider = { getSagaDef: () => null };

describe('SagaJobHandler with plugin sagas', () => {
  it('leaves the device auto-collection cooldown alone after a plugin saga names a device', async () => {
    const clearCooldownAndEnqueue = vi.fn<SagaCooldownClearer['clearCooldownAndEnqueue']>(async () => {});

    await makeHandler(registered, { clearCooldownAndEnqueue }).handle(
      makeJob(PLUGIN_SAGA, { device_id: 'device-1', lock_key: 'zone-1' }),
    );

    expect(clearCooldownAndEnqueue).not.toHaveBeenCalled();
  });

  it('still clears the cooldown after a core saga on the same device', async () => {
    const clearCooldownAndEnqueue = vi.fn<SagaCooldownClearer['clearCooldownAndEnqueue']>(async () => {});

    await makeHandler(registered, { clearCooldownAndEnqueue }).handle(makeJob(CORE_SAGA, { device_id: 'device-1' }));

    expect(clearCooldownAndEnqueue).toHaveBeenCalledWith('device-1', 'plan-1');
  });

  it('fails an unregistered saga with a terminal UnknownSagaWorkflow naming the saga', async () => {
    const handler = makeHandler(unregistered, { clearCooldownAndEnqueue: async () => {} });

    const failure: unknown = await handler
      .handle(makeJob(PLUGIN_SAGA, { device_id: 'device-1' }))
      .catch((error) => error);

    expect(failure).toBeInstanceOf(UnknownSagaWorkflow);
    expect(failure).toMatchObject({ sagaName: PLUGIN_SAGA });
  });

  it('refuses a payload its saga def schema rejects before any plan exists', async () => {
    const clearCooldownAndEnqueue = vi.fn<SagaCooldownClearer['clearCooldownAndEnqueue']>(async () => {});

    await expect(
      makeHandler(strict, { clearCooldownAndEnqueue }).handle(makeJob(CORE_SAGA, { device_id: 'device-1', extra: 1 })),
    ).rejects.toThrow(/Invalid payload for saga 'provision'/);
    expect(clearCooldownAndEnqueue).not.toHaveBeenCalled();
  });
});
