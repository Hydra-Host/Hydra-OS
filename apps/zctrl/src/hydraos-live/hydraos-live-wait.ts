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

import { HydraOsLiveNotReadyError, hydraOsLiveNotReady } from './hydraos-live-readiness.service';
import { getLiveAgentSignalCollector, type LiveAgentSignalCollectorLike } from './live-agent-signals';
import type { LiveAgentSilence, LiveCauseDiagnosticFactoryLike } from './live-cause.diagnostic';

type LiveWaitContext = Pick<SagaContext, 'jobId' | 'deviceId' | 'planId' | 'stepName' | 'publishDeadline' | 'payload'>;

// one diagnostic serves the wait and the failure, so the thrown cause is the evidence the wait ran out on;
// the plan is re-read before every poll so a hub cancel ends the wait within one interval with PlanCancelled
export async function waitForHydraOsLiveOrThrow(
  factory: HydraOsLiveReadinessServiceFactoryLike,
  causes: LiveCauseDiagnosticFactoryLike,
  plans: () => PlanReader | null,
  logger: Pick<StepLoggerLike, 'warning'>,
  ctx: LiveWaitContext,
  signals: () => LiveAgentSignalCollectorLike | null = getLiveAgentSignalCollector,
): Promise<void> {
  const deviceId = String(ctx.deviceId);
  let silence: LiveAgentSilence | null = null;
  const diagnose = causes.create({ deviceId, planId: ctx.planId }, (seen) => {
    silence = seen;
  });
  const service = await factory.create(ctx.jobId);
  let ready: boolean;
  try {
    ready = await service.waitForHydraOsLive(deviceId, {
      diagnosticCheck: diagnose,
      publishDeadline: ctx.publishDeadline,
      beforePoll: () => throwIfPlanEnded(ctx, plans, logger),
    });
  } catch (error) {
    if (error instanceof HydraOsLiveNotReadyError) throw await withAgentSignals(error, silence, signals(), ctx);
    throw error;
  }
  if (!ready) {
    const failure = hydraOsLiveNotReady((await diagnose())?.reason ?? null);
    throw await withAgentSignals(failure, silence, signals(), ctx);
  }
}

// only a live OS that reached the zone controller and stayed without an agent has signals to read
async function withAgentSignals(
  failure: HydraOsLiveNotReadyError,
  silence: LiveAgentSilence | null,
  collector: LiveAgentSignalCollectorLike | null,
  ctx: LiveWaitContext,
): Promise<HydraOsLiveNotReadyError> {
  if (silence === null || collector === null) return failure;
  const signals = await collector.collect({
    jobId: ctx.jobId,
    deviceId: String(ctx.deviceId),
    trigger: 'never_connected',
    sinceMs: silence.sinceMs,
    liveIp: silence.liveIp,
    payload: ctx.payload,
  });
  return failure.withAgentSignals(signals);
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
