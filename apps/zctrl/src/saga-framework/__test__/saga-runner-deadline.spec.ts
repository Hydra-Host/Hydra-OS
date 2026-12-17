import { describe, expect, it } from 'vitest';

import { SagaRunnerService } from '../saga-runner.service';
import type { SagaContext, SagaSteps, StepWarning } from '../saga.types';
import { JobStatus } from '../state.types';
import {
  makeInMemoryPlanManager,
  makeNotificationRecorder,
  makePlan,
  makeStep,
  type NotificationEvent,
} from './saga-harness';

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const DEADLINE = { deadline_at_ms: 1_890_000, budget_ms: 1_800_000 };
const WARNING: StepWarning = { code: 'PXE-117', message: 'the kernel booted with ip=dhcp on a prefix without dhcp' };

async function runWaitStep(execute: (ctx: SagaContext) => Promise<unknown>) {
  const notifications: NotificationEvent[] = [];
  const rewindLog: Array<[string, string]> = [];
  const saga: SagaSteps = {
    name: 'commission',
    steps: [{ name: 'wait_for_brokkr_live', operation: 'Wait for Hydra OS Live', maxAttempts: 1, execute }],
  };
  const { manager, plans } = makeInMemoryPlanManager(makePlan([makeStep('wait_for_brokkr_live')]), rewindLog);
  const runner = new SagaRunnerService(manager, makeNotificationRecorder(notifications), silentLogger);
  await runner.execute(saga, { planId: 'plan-1', payload: {} });
  return { notifications, plans };
}

describe('SagaRunnerService step deadline publishing', () => {
  it('sends the deadline beside the result on a second RUNNING notification', async () => {
    const run = await runWaitStep(async (ctx) => {
      await ctx.publishDeadline?.(DEADLINE);
      return { os_ready: true };
    });

    const running = run.notifications.filter(
      (event) => event.status === JobStatus.RUNNING && event.step_name !== '__plan__',
    );
    expect(running).toHaveLength(2);
    expect(running[0]).toMatchObject({ result: null, deadline: null });
    expect(running[1]).toMatchObject({ result: null, deadline: DEADLINE, warning: null });
    expect(run.plans.get('plan-1')?.steps[0]?.result).toEqual({ os_ready: true });
    expect(run.plans.get('plan-1')?.steps[0]?.status).toBe(JobStatus.COMPLETED);
  });

  it('records the deadline as the running step result in the plan while the step runs', async () => {
    const seenAtPublish: unknown[] = [];
    const notifications: NotificationEvent[] = [];
    const rewindLog: Array<[string, string]> = [];
    const { manager } = makeInMemoryPlanManager(makePlan([makeStep('wait_for_brokkr_live')]), rewindLog);
    const saga: SagaSteps = {
      name: 'commission',
      steps: [
        {
          name: 'wait_for_brokkr_live',
          operation: 'Wait for Hydra OS Live',
          maxAttempts: 1,
          execute: async (ctx: SagaContext) => {
            await ctx.publishDeadline?.(DEADLINE);
            seenAtPublish.push((await manager.getPlan('plan-1'))?.steps[0]?.result);
            return { os_ready: true };
          },
        },
      ],
    };
    const runner = new SagaRunnerService(manager, makeNotificationRecorder(notifications), silentLogger);

    await runner.execute(saga, { planId: 'plan-1', payload: {} });

    expect(seenAtPublish).toEqual([DEADLINE]);
  });

  it('sends an attached warning beside the result on the completion notification', async () => {
    const run = await runWaitStep(async (ctx) => {
      ctx.attachWarning?.(WARNING);
      return { contacted: false };
    });

    const completed = run.notifications.find((event) => event.status === JobStatus.COMPLETED);
    expect(completed).toMatchObject({ result: { contacted: false }, warning: WARNING, deadline: null });
    expect(run.plans.get('plan-1')?.steps[0]?.result).toEqual({ contacted: false });
  });

  it('sends no warning when the step attached none', async () => {
    const run = await runWaitStep(async () => ({ os_ready: true }));

    const completed = run.notifications.find((event) => event.status === JobStatus.COMPLETED);
    expect(completed).toMatchObject({ warning: null, deadline: null });
  });
});
