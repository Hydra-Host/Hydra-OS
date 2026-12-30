import { parsePluginSagaName } from '@hydrahost/plugin-sdk';
import { Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';

import { getErrorMessage } from '../common/error-utils';

import { isRecord } from '@repo/utils';

import { AgentNotConnected, AgentNotResponsive } from '@repo/agent-channel-server';
import { getLiveAgentSignalCollector, type LiveAgentSignalCollectorLike } from '../hydraos-live/live-agent-signals';
import { ContextLogger } from '../logger/logger.service';
import type { StepTransitionEvent } from '../saga-framework/notifications.service';
import { planHardwareTouched } from '../saga-framework/plan-manager.service';
import { LockLost } from '../saga-framework/saga-runner.service';
import { JobStatus } from '../saga-framework/state.types';
import { ZoneCryptoService } from '../zone-crypto/zone-crypto.service';

import {
  AGENT_HANDOFF_REDELAY_SECONDS,
  AgentLost,
  AgentWaitExceeded,
  DeviceLockWaitExceeded,
  EnvelopeDeferralBudgetExceeded,
  HANDOFF_REDELAY_ESCALATION,
  JOB_NAME,
  SagaPayloadInvalid,
  UnknownSagaWorkflow,
} from './bullmq.types';
import {
  DEFAULT_LOCK_WAIT_CACHE,
  DEFAULT_NOTIFICATIONS,
  DEFAULT_PLAN_FAILURE,
  DEFAULT_PROCESSOR_CONFIG,
} from './handlers.defaults';
import { CrossZctrlHandoff, DeviceLockUnavailable } from './handlers.errors';
import { agentWaitEvent, deviceIdFromJob, lockWaitEvent, planEvent } from './handlers.events';
import {
  handoffDeferJobKey,
  handoffDeferRedisKey,
  parseHandoffDeferState,
  resealZctrlLocalJob,
  type HandoffDeferState,
} from './handlers.redelay';
import type {
  AgentLossReader,
  BullmqProcessorConfig,
  BullmqProcessorLogger,
  InboundEnvelopeOpener,
  JobHandler,
  LifecycleNotifications,
  LifecyclePlanFailure,
  LockWaitCache,
  ProcessableJob,
} from './handlers.types';
import {
  calculateLockWaitTtlSeconds,
  isLockWaitHardCapExceeded,
  lockWaitElapsedSeconds,
  lockWaitRedisKey,
  markLockWaitNotified,
  parseLockWaitState,
  recordLockContention,
  serializeLockWaitState,
  shouldNotifyLockWait,
  type LockWaitState,
} from './lock-wait';
import { FRESHNESS_WINDOW_MS } from './sealed-envelope';

function isCrossZctrlError(error: unknown): error is AgentNotConnected | AgentNotResponsive {
  return error instanceof AgentNotConnected || error instanceof AgentNotResponsive;
}

const planStartSchema = z.object({
  created_at: z.number(),
  started_at: z.number().nullable(),
  steps: z.array(z.object({ result: z.unknown() })).optional(),
});

const powerStampsSchema = z.object({
  powered_off_at_ms: z.number().optional(),
  powered_on_at_ms: z.number().optional(),
});

// the session close trails a BMC power-off by up to the gRPC keepalive time plus its timeout (40 s)
const OWN_POWER_ACTION_SLACK_MS = 60_000;

function lastPowerActionMs(steps: ReadonlyArray<{ result?: unknown }>): number | null {
  const stamps = steps.flatMap((step) => {
    const parsed = powerStampsSchema.safeParse(step.result);
    if (!parsed.success) return [];
    return [parsed.data.powered_off_at_ms, parsed.data.powered_on_at_ms].filter((stamp) => stamp !== undefined);
  });
  return stamps.length === 0 ? null : Math.max(...stamps);
}

// nothing is wrong with the job itself, so the plugin that queued it can queue it again
const LOCK_WAIT_EXCEEDED_RESULT = { error_code: 'lock_wait_exceeded', retryable: true };

const JOB_SAGA_NAMES: Readonly<Record<string, string>> = {
  [JOB_NAME.COLLECTION_RUN]: 'inventory_collection',
};

@Injectable()
export class BullmqProcessorService {
  private readonly handlers: ReadonlyMap<string, JobHandler>;
  private readonly config: BullmqProcessorConfig;

  constructor(
    handlers: Readonly<Record<string, JobHandler | undefined>>,
    private readonly envelopeOpener: InboundEnvelopeOpener,
    @Optional() private readonly logger: BullmqProcessorLogger = new ContextLogger(),
    configOrLockLostDelay: BullmqProcessorConfig | number = DEFAULT_PROCESSOR_CONFIG,
    private readonly lockWaitCache: LockWaitCache = DEFAULT_LOCK_WAIT_CACHE,
    private readonly planManager: LifecyclePlanFailure = DEFAULT_PLAN_FAILURE,
    private readonly notifications: LifecycleNotifications = DEFAULT_NOTIFICATIONS,
    @Optional() private readonly zoneCrypto?: ZoneCryptoService,
    private readonly agentLoss: AgentLossReader | null = null,
    private readonly agentSignals: () => LiveAgentSignalCollectorLike | null = getLiveAgentSignalCollector,
  ) {
    const m = new Map<string, JobHandler>();
    for (const [name, handler] of Object.entries(handlers)) {
      if (handler) m.set(name, handler);
    }
    this.handlers = m;
    this.config =
      typeof configOrLockLostDelay === 'number'
        ? { ...DEFAULT_PROCESSOR_CONFIG, lockLostRedelaySeconds: configOrLockLostDelay / 1_000 }
        : configOrLockLostDelay;
  }

  async process(job: ProcessableJob<unknown>, jobToken: string): Promise<unknown> {
    const { payload, createdAtMs, isZctrlLocal } = await this.envelopeOpener.open(job);
    const mutableJob = job as ProcessableJob<unknown> & { data: unknown };
    mutableJob.data = payload;
    mutableJob.isZctrlLocal = isZctrlLocal;
    mutableJob.createdAtMs = createdAtMs;
    if (!isRecord(payload)) {
      const tag = payload === null ? 'null' : Array.isArray(payload) ? 'array' : typeof payload;
      throw new TypeError(`Expected a plain object but received ${tag}`);
    }
    const planIdForLog = String(payload['plan_id'] ?? '');
    await this.logProcessingJob(mutableJob.name, mutableJob.id, planIdForLog);
    const dispatchJob = mutableJob as ProcessableJob<Record<string, unknown>>;
    const mappedSagaName = JOB_SAGA_NAMES[dispatchJob.name];
    if (mappedSagaName !== undefined && !('saga_name' in dispatchJob.data)) {
      dispatchJob.data.saga_name = mappedSagaName;
    }
    const lockWaitKey = lockWaitRedisKey(dispatchJob.id ?? planIdForLog);
    const rawLockWait = await this.lockWaitCache.get(lockWaitKey, planIdForLog);
    const stashedLockWait = parseLockWaitState(rawLockWait);
    if (rawLockWait !== null && stashedLockWait === null) {
      await this.logger.warning(`Discarding malformed lock-wait state for job ${dispatchJob.id ?? ''}`, {
        jobId: planIdForLog,
      });
    }

    const handler = this.handlers.get(dispatchJob.name);
    if (handler === undefined) {
      await this.logger.error(`No handler registered for job type: ${dispatchJob.name}`, {
        jobId: planIdForLog,
      });
      throw new Error(`No handler registered for job type: ${dispatchJob.name}`);
    }

    try {
      const result = await handler(dispatchJob, jobToken);
      await this.cleanupLockWait(lockWaitKey, rawLockWait, planIdForLog);
      await this.clearHandoffDefer(dispatchJob, planIdForLog);
      return result;
    } catch (error) {
      if (error instanceof CrossZctrlHandoff) {
        throw error;
      }
      if (error instanceof DeviceLockUnavailable) {
        await this.clearHandoffDefer(dispatchJob, planIdForLog);
        await this.handleLockContention(
          dispatchJob,
          jobToken,
          error,
          stashedLockWait,
          lockWaitKey,
          planIdForLog,
          createdAtMs,
          isZctrlLocal,
        );
      }
      if (isCrossZctrlError(error)) {
        const reason = getErrorMessage(error);
        await this.cleanupLockWait(lockWaitKey, rawLockWait, planIdForLog);
        const handoffDelayMs = await this.enforceHandoffDeadline(dispatchJob, planIdForLog, reason, error.device_id);
        await this.rescheduleDelayed(
          dispatchJob,
          jobToken,
          handoffDelayMs,
          `cross-zone-controller handoff: ${reason}`,
          createdAtMs,
          isZctrlLocal,
        );
        throw new CrossZctrlHandoff(`cross-zone-controller handoff: ${reason}`);
      }
      if (error instanceof LockLost) {
        const reason = getErrorMessage(error);
        await this.logger.warning(
          `Saga '${String(dispatchJob.data.saga_name ?? 'unknown')}' aborted for plan ${planIdForLog}: ${reason}`,
          { jobId: planIdForLog },
        );
        await this.cleanupLockWait(lockWaitKey, rawLockWait, planIdForLog);
        await this.clearHandoffDefer(dispatchJob, planIdForLog);
        await this.rescheduleDelayed(
          dispatchJob,
          jobToken,
          Math.trunc(this.config.lockLostRedelaySeconds * 1_000),
          `lock recovery: ${reason}`,
          createdAtMs,
          isZctrlLocal,
        );
        throw new CrossZctrlHandoff(`lock recovery: ${reason}`);
      }
      if (error instanceof UnknownSagaWorkflow) {
        const reason =
          parsePluginSagaName(error.sagaName) !== null
            ? `saga '${error.sagaName}' is not registered on this zone controller; ` +
              'enable its plugin on every zone controller of the zone (BRIDGE_PLUGIN_<ID>_ENABLED)'
            : `saga '${error.sagaName}' is not registered on this zone controller`;
        await this.notifySafely(
          await this.planFailedEvent(dispatchJob, reason, {
            error_code: 'saga_not_registered',
            retryable: false,
            saga: error.sagaName,
          }),
          planIdForLog,
        );
      }
      if (error instanceof SagaPayloadInvalid) {
        await this.notifySafely(
          await this.planFailedEvent(dispatchJob, error.message, {
            error_code: 'payload_invalid',
            retryable: false,
            saga: error.sagaName,
          }),
          planIdForLog,
        );
      }
      await this.logger.error(
        `Job handler failed: name=${dispatchJob.name} id=${dispatchJob.id ?? ''}: ${getErrorMessage(error)}`,
        { jobId: planIdForLog },
      );
      throw error;
    }
  }

  private async handleLockContention(
    job: ProcessableJob<Record<string, unknown>>,
    jobToken: string,
    error: DeviceLockUnavailable,
    stashedLockWait: LockWaitState | null,
    lockWaitKey: string,
    planId: string,
    createdAtMs: number,
    isZctrlLocal: boolean,
  ): Promise<never> {
    const now = Date.now() / 1_000;
    const currentLockWait = stashedLockWait?.lock_key === error.lockKey ? stashedLockWait : null;
    let lockWait = recordLockContention(currentLockWait, error.lockKey, now, error.holderInfo);
    const elapsed = lockWaitElapsedSeconds(lockWait, now);
    const ttl = calculateLockWaitTtlSeconds(this.config.lockWaitHardCapSeconds);

    if (isLockWaitHardCapExceeded(lockWait, now, this.config.lockWaitHardCapSeconds)) {
      const holder = lockWait.holder_saga_name === undefined ? '' : ` held by ${lockWait.holder_saga_name}`;
      const hardCapError = `Lock wait exceeded hard cap (${this.config.lockWaitHardCapSeconds}s) on ${error.lockKey}${holder}`;
      await this.persistLockWait(lockWaitKey, lockWait, ttl, planId);
      await this.logger.error(
        `Lock wait hard cap exceeded on ${error.lockKey}: ${elapsed.toFixed(0)}s elapsed, ` +
          `${lockWait.attempts} attempts, holder=${lockWait.holder_plan_id ?? '?'} ` +
          `(${lockWait.holder_saga_name ?? '?'})`,
        { jobId: planId },
      );
      await this.failPlanTerminally(
        job,
        planId,
        hardCapError,
        lockWaitEvent(job, JobStatus.FAILED, lockWait, hardCapError),
        LOCK_WAIT_EXCEEDED_RESULT,
      );
      throw new DeviceLockWaitExceeded(error.lockKey, elapsed, lockWait.attempts);
    }

    if (elapsed >= this.config.lockWaitWarningSeconds) {
      await this.logger.warning(
        `Lock contention on ${error.lockKey}: ${elapsed.toFixed(0)}s elapsed, ${lockWait.attempts} attempts, ` +
          `holder=${lockWait.holder_plan_id ?? '?'} (${lockWait.holder_saga_name ?? '?'})`,
        { jobId: planId },
      );
      if (shouldNotifyLockWait(lockWait, now, this.config.lockWaitWarningSeconds)) {
        await this.notifySafely(lockWaitEvent(job, JobStatus.BLOCKED, lockWait), planId);
        lockWait = markLockWaitNotified(lockWait, now);
      }
    }

    await this.persistLockWait(lockWaitKey, lockWait, ttl, planId);
    await this.rescheduleDelayed(
      job,
      jobToken,
      Math.trunc(AGENT_HANDOFF_REDELAY_SECONDS * 1_000),
      `lock contention: ${error.lockKey}`,
      createdAtMs,
      isZctrlLocal,
      lockWait,
    );
    throw new CrossZctrlHandoff(`lock contention: ${error.lockKey}`);
  }

  private async persistLockWait(key: string, lockWait: LockWaitState, ttl: number, planId: string): Promise<void> {
    await this.lockWaitCache.set(key, serializeLockWaitState(lockWait), ttl, planId);
  }

  private async cleanupLockWait(key: string, rawLockWait: string | null, planId: string): Promise<void> {
    if (rawLockWait !== null) {
      await this.lockWaitCache.delete(key, planId);
    }
  }

  private async failPlanTerminally(
    job: ProcessableJob<Record<string, unknown>>,
    planId: string,
    error: string,
    stepEvent: StepTransitionEvent,
    planResult?: Record<string, unknown>,
  ): Promise<void> {
    await this.planManager.failPlan(planId, error);
    await this.notifySafely(stepEvent, planId);
    await this.notifySafely(await this.planFailedEvent(job, error, planResult), planId);
  }

  private async planFailedEvent(
    job: ProcessableJob<Record<string, unknown>>,
    error: string,
    result?: Record<string, unknown>,
  ): Promise<StepTransitionEvent> {
    const planId = String(job.data.plan_id ?? '');
    return planEvent(job, error, result, await this.persistedHardwareTouched(planId));
  }

  private async persistedHardwareTouched(planId: string): Promise<boolean | undefined> {
    const plans = this.planManager;
    if (plans.getPlan === undefined) return undefined;
    try {
      return planHardwareTouched(await plans.getPlan(planId));
    } catch (error) {
      await this.logger.warning(`Plan ${planId} could not be read for hardware_touched: ${getErrorMessage(error)}`, {
        jobId: planId,
      });
      return undefined;
    }
  }

  private async notifySafely(event: StepTransitionEvent, planId: string): Promise<void> {
    try {
      await this.notifications.notifyStepTransition(event);
    } catch (error) {
      await this.logger.warning(
        `Notification failed for plan ${planId} step ${event.stepName}: ${getErrorMessage(error)}`,
        { jobId: planId },
      );
    }
  }

  private async enforceHandoffDeadline(
    job: ProcessableJob<Record<string, unknown>>,
    planId: string,
    reason: string,
    agentDeviceId: string,
  ): Promise<number> {
    const key = handoffDeferRedisKey(handoffDeferJobKey(job, planId));
    const now = Date.now() / 1_000;
    const raw = await this.lockWaitCache.get(key, planId);
    const existing = parseHandoffDeferState(raw);
    if (raw !== null && existing === null) {
      await this.logger.warning(`Discarding malformed handoff-defer state for job ${job.id ?? ''}`, {
        jobId: planId,
      });
    }
    const state: HandoffDeferState = existing
      ? { first_deferred_at: existing.first_deferred_at, attempts: existing.attempts + 1 }
      : { first_deferred_at: now, attempts: 1 };
    const elapsed = now - state.first_deferred_at;
    const cap = this.config.agentWaitHardCapSeconds;
    const ttl = calculateLockWaitTtlSeconds(cap);
    await this.lockWaitCache.set(key, JSON.stringify(state), ttl, planId);

    if (cap > 0 && elapsed > cap) {
      const hardCapError = `Agent wait exceeded hard cap (${cap}s): ${reason}`;
      await this.logger.error(
        `Agent wait hard cap exceeded for job ${job.id ?? ''}: ${elapsed.toFixed(0)}s elapsed, ` +
          `${state.attempts} handoff attempts`,
        { jobId: planId },
      );
      await this.failPlanTerminally(job, planId, hardCapError, agentWaitEvent(job, state, hardCapError));
      throw new AgentWaitExceeded(String(deviceIdFromJob(job)), elapsed, state.attempts);
    }

    const tier = HANDOFF_REDELAY_ESCALATION.find((entry) => elapsed < entry.maxElapsedSeconds);
    const tierDelayMs = Math.trunc((tier?.delaySeconds ?? AGENT_HANDOFF_REDELAY_SECONDS) * 1_000);

    const loss = await this.ownAgentLoss(job, planId, agentDeviceId);
    if (loss === null) return tierDelayMs;
    const grace = this.config.agentLossGraceSeconds ?? 0;
    const remainingMs = loss.lostAtMs + grace * 1_000 - now * 1_000;
    if (remainingMs > 0) return Math.min(tierDelayMs, Math.ceil(remainingMs) + 1_000);
    const lost = new AgentLost(agentDeviceId, loss.lostAtMs, grace);
    await this.logger.error(`${lost.message}; failing the plan (${state.attempts} handoff attempts)`, {
      jobId: planId,
    });
    const signals = await this.agentSignals()?.collect({
      jobId: planId,
      deviceId: agentDeviceId,
      trigger: 'lost',
      sinceMs: loss.lostAtMs,
      liveIp: loss.peerIp,
      payload: job.data.payload,
    });
    await this.failPlanTerminally(
      job,
      planId,
      lost.message,
      agentWaitEvent(job, state, lost.message, { lost_at_ms: loss.lostAtMs, grace_seconds: grace }, signals),
    );
    throw lost;
  }

  // only the saga's own device agent, lost after this plan started and not by its power action: a session that closed
  // earlier, one another instance still holds, or one the plan powered down keeps the handoff wait up to the hard cap
  private async ownAgentLoss(
    job: ProcessableJob<Record<string, unknown>>,
    planId: string,
    agentDeviceId: string,
  ): Promise<{ lostAtMs: number; peerIp: string | null } | null> {
    const grace = this.config.agentLossGraceSeconds ?? 0;
    if (grace <= 0 || this.agentLoss === null || this.planManager.getPlan === undefined) return null;
    if (String(deviceIdFromJob(job)) !== agentDeviceId) return null;
    try {
      const loss = await this.agentLoss(agentDeviceId);
      if (!loss.lost || loss.lostAtMs === null) return null;
      const plan = planStartSchema.safeParse(await this.planManager.getPlan(planId));
      if (!plan.success) return null;
      const planStartMs = (plan.data.started_at ?? plan.data.created_at) * 1_000;
      if (loss.lostAtMs < planStartMs) return null;
      // the plan's own power action explains the close, and the boot it starts can outlast the grace
      const powerActionMs = lastPowerActionMs(plan.data.steps ?? []);
      if (powerActionMs !== null && powerActionMs >= loss.lostAtMs - OWN_POWER_ACTION_SLACK_MS) return null;
      return { lostAtMs: loss.lostAtMs, peerIp: loss.peerIp };
    } catch (error) {
      await this.logger.warning(
        `Agent session record for device ${agentDeviceId} could not be read: ${getErrorMessage(error)}`,
        { jobId: planId },
      );
      return null;
    }
  }

  private async clearHandoffDefer(job: ProcessableJob<Record<string, unknown>>, planId: string): Promise<void> {
    const key = handoffDeferRedisKey(handoffDeferJobKey(job, planId));
    await this.lockWaitCache.delete(key, planId);
  }

  private async rescheduleDelayed(
    job: ProcessableJob<Record<string, unknown>>,
    jobToken: string,
    delayMs: number,
    reason: string,
    createdAtMs: number,
    isZctrlLocal: boolean,
    lockWait?: LockWaitState,
  ): Promise<void> {
    const timestamp = Date.now();
    const zone = this.zoneCrypto?.get() ?? null;
    // a reseal re-mints __bridge_local_ts, so the reopen measures freshness from now, not from the seal
    const windowStartMs = zone ? timestamp : createdAtMs;
    if (timestamp + delayMs >= windowStartMs + FRESHNESS_WINDOW_MS) {
      const planId = String(job.data.plan_id ?? '');
      const terminalError = `Envelope freshness budget exhausted before ${reason}`;
      await this.logger.error(terminalError, { jobId: planId });
      await this.planManager.failPlan(planId, terminalError);
      if (lockWait !== undefined) {
        await this.notifySafely(lockWaitEvent(job, JobStatus.FAILED, lockWait, terminalError), planId);
      }
      const planResult = lockWait === undefined ? undefined : LOCK_WAIT_EXCEEDED_RESULT;
      await this.notifySafely(await this.planFailedEvent(job, terminalError, planResult), planId);
      throw new EnvelopeDeferralBudgetExceeded(terminalError);
    }

    const fieldsToUpdate = zone ? resealZctrlLocalJob(job, zone.zctrlLocalRoot) : isZctrlLocal ? {} : undefined;

    await job.scripts.moveToDelayed(job.id, timestamp, delayMs, jobToken, {
      fieldsToUpdate,
      fetchNext: false,
      workerOpts: job.queue.opts,
      skipAttempt: true,
    });
    void this.logger.info(
      `BullMQ job ${job.id ?? ''} (${job.name}) rescheduled to delayed (+${delayMs.toFixed(0)}ms): ${reason}`,
    );
  }

  protected async logProcessingJob(name: string, id: string | null, planId: string): Promise<void> {
    await this.logger.info(`Processing job: name=${name} id=${id ?? ''}`, { jobId: planId });
  }
}

export { CrossZctrlHandoff, DeviceLockUnavailable, JOB_NAME };
export type {
  AgentLossReader,
  BullmqProcessorConfig,
  BullmqProcessorLogger,
  InboundEnvelopeOpener,
  JobHandler,
  LifecycleNotifications,
  LifecyclePlanFailure,
  LockWaitCache,
  ProcessableJob,
};
