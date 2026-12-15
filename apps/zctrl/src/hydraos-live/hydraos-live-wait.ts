import { getErrorMessage } from '../common/error-utils';
import type {
  HydraOsLiveReadinessServiceFactoryLike,
  StepLoggerLike,
} from '../oob/power/power-management-service.types';
import type { PlanReader } from '../saga-framework/plan-manager-holder';
import type { LifecyclePlan } from '../saga-framework/plan.types';
import { PlanCancelled } from '../saga-framework/saga-runner.service';
import type { SagaContext } from '../saga-framework/saga.types';
import { TERMINAL_STATUSES } from '../saga-framework/state.types';

import { hydraOsLiveNotReady } from './hydraos-live-readiness.service';
import type { LiveCauseDiagnosticFactoryLike } from './live-cause.diagnostic';

type LiveWaitContext = Pick<SagaContext, 'jobId' | 'deviceId' | 'planId' | 'stepName' | 'publishDeadline'>;

// one diagnostic serves the wait and the failure, so the thrown cause is the evidence the wait ran out on;
// the plan is re-read before every poll so a hub cancel ends the wait within one interval with PlanCancelled
export async function waitForHydraOsLiveOrThrow(
  factory: HydraOsLiveReadinessServiceFactoryLike,
  causes: LiveCauseDiagnosticFactoryLike,
  plans: () => PlanReader | null,
  logger: Pick<StepLoggerLike, 'warning'>,
  ctx: LiveWaitContext,
): Promise<void> {
  const deviceId = String(ctx.deviceId);
  const diagnose = causes.create({ deviceId, planId: ctx.planId });
  const service = await factory.create(ctx.jobId);
  const ready = await service.waitForHydraOsLive(deviceId, {
    diagnosticCheck: diagnose,
    publishDeadline: ctx.publishDeadline,
    beforePoll: () => throwIfPlanEnded(ctx, plans, logger),
  });
  if (!ready) throw hydraOsLiveNotReady((await diagnose())?.reason ?? null);
}

export async function throwIfPlanEnded(
  ctx: Pick<LiveWaitContext, 'jobId' | 'planId' | 'stepName'>,
  plans: () => PlanReader | null,
  logger: Pick<StepLoggerLike, 'warning'>,
): Promise<void> {
  const reader = plans();
  if (reader === null) return;
  let plan: LifecyclePlan | null;
  try {
    plan = await reader.getPlan(ctx.planId);
  } catch (error) {
    // a transient read failure must not end a wait the hub still wants
    await logger.warning(`Plan ${ctx.planId} could not be re-read during ${ctx.stepName}: ${getErrorMessage(error)}`, {
      jobId: ctx.jobId,
    });
    return;
  }
  if (plan === null) throw new PlanCancelled(`plan ${ctx.planId} no longer exists`);
  if (TERMINAL_STATUSES.has(plan.status)) throw new PlanCancelled(`plan ${ctx.planId} is ${plan.status}`);
}
