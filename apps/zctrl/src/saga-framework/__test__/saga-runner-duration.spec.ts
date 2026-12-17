import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NotificationsService, type ResultsQueueProducer } from '../notifications.service';
import { SagaRunnerService } from '../saga-runner.service';
import type { SagaSteps } from '../saga.types';
import { makeInMemoryPlanManager, makePlan, makeStep, silentLogger } from './saga-harness';

const START_MS = 1_800_000_000_000;

function makeProducer() {
  const enqueueResult = vi.fn<ResultsQueueProducer['enqueueResult']>(async () => true);
  const enqueueJobCompleted = vi.fn<ResultsQueueProducer['enqueueJobCompleted']>(async () => true);
  return { producer: { enqueueResult, enqueueJobCompleted }, enqueueJobCompleted };
}

// each step takes the given wall-clock seconds, so the plan drops back to PENDING between them
function timedSaga(stepSeconds: number[]): SagaSteps {
  return {
    name: 'reboot',
    steps: stepSeconds.map((seconds, index) => ({
      name: `step_${index}`,
      operation: `step ${index}`,
      maxAttempts: 1,
      execute: async () => {
        vi.setSystemTime(Date.now() + seconds * 1_000);
        return { ok: true };
      },
    })),
  };
}

async function runTimedSaga(stepSeconds: number[], queuedSeconds: number) {
  const createdAt = START_MS / 1_000;
  const initial = makePlan(
    stepSeconds.map((_, index) => makeStep(`step_${index}`, { created_at: createdAt })),
    { plan_id: 'plan-1', created_at: createdAt, metadata: { saga_name: 'reboot' } },
  );
  vi.setSystemTime(START_MS + queuedSeconds * 1_000);
  const { manager } = makeInMemoryPlanManager(initial, []);
  const { producer, enqueueJobCompleted } = makeProducer();
  const runner = new SagaRunnerService(manager, new NotificationsService(producer, silentLogger), silentLogger);
  await runner.execute(timedSaga(stepSeconds), { planId: 'plan-1', payload: {} });
  return enqueueJobCompleted;
}

describe('SagaRunnerService job.completed duration', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports the seconds from plan creation to completion, across every step', async () => {
    const enqueueJobCompleted = await runTimedSaga([30, 50, 12.5], 2);

    expect(enqueueJobCompleted).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ sagaName: 'reboot', status: 'complete', durationSeconds: 94.5 }),
    );
  });

  it('reports zero seconds rather than a negative duration when the clock stepped back', async () => {
    const enqueueJobCompleted = await runTimedSaga([1], -10);

    expect(enqueueJobCompleted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ durationSeconds: 0 }));
  });
});
