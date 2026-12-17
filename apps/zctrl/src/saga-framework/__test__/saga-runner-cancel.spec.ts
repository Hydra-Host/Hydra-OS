import { describe, expect, it } from 'vitest';

import { PlanCancelled, SagaRunnerService } from '../saga-runner.service';
import type { SagaContext, SagaSteps } from '../saga.types';
import { JobStatus } from '../state.types';
import {
  makeInMemoryPlanManager,
  makeNotificationRecorder,
  makePlan,
  makeStep,
  silentLogger,
  type NotificationEvent,
} from './saga-harness';

describe('SagaRunnerService plan cancellation', () => {
  it('ends a step that saw the hub cancel the plan as cancelled and runs nothing after it', async () => {
    const notifications: NotificationEvent[] = [];
    const initial = makePlan([makeStep('wait'), makeStep('after')], { plan_id: 'plan-1' });
    const { manager, plans } = makeInMemoryPlanManager(initial, []);
    const ran: string[] = [];
    const saga: SagaSteps = {
      name: 'enrich_via_pxe',
      steps: [
        {
          name: 'wait',
          effect: 'read',
          execute: async (ctx: SagaContext) => {
            ran.push(ctx.stepName);
            const current = plans.get('plan-1');
            if (current) plans.set('plan-1', { ...current, status: JobStatus.CANCELLED });
            throw new PlanCancelled('plan plan-1 was cancelled by the hub');
          },
        },
        {
          name: 'after',
          execute: async (ctx: SagaContext) => {
            ran.push(ctx.stepName);
            return {};
          },
        },
      ],
    };
    const runner = new SagaRunnerService(manager, makeNotificationRecorder(notifications), silentLogger);

    const finalPlan = await runner.execute(saga, { planId: 'plan-1', payload: {} });

    expect(ran).toEqual(['wait']);
    expect(finalPlan?.status).toBe(JobStatus.CANCELLED);
    expect(finalPlan?.steps.map((step) => [step.step_name, step.status])).toEqual([
      ['wait', JobStatus.CANCELLED],
      ['after', JobStatus.PENDING],
    ]);
    expect(finalPlan?.steps[0]?.error).toBe('plan plan-1 was cancelled by the hub');
    expect(notifications.map((event) => [event.step_name, event.status])).toEqual([
      ['__plan__', JobStatus.RUNNING],
      ['wait', JobStatus.RUNNING],
    ]);
  });
});
