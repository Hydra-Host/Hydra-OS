import { PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import {
  JobType,
  LifecycleJobPhase,
  Prisma,
  ServerLifecycleStatus,
  ServerPowerStatus,
  fabricHoldWhere,
} from '@repo/database';
import type { JobResultEnvelope } from '@repo/hub-zctrl-protocol';
import {
  DeviceTelemetrySync,
  LIFECYCLE_WATCHDOG_QUEUE,
  LifecycleJobRecord,
  PHONE_HOME_EVENT_TYPE,
  PHONE_HOME_OPERATION,
  PHONE_HOME_WATCHDOG_JOB,
  PLAN_CANCEL_EVENT_TYPE,
  PLAN_CANCEL_OPERATION,
  POWER_WATCHDOG_EVENT_TYPE,
  POWER_WATCHDOG_OPERATION,
  STUCK_SWEEP_EVENT_TYPE,
  STUCK_SWEEP_OPERATION,
  SYSTEM_JOB_TYPES,
  TERMINAL_PHASES,
  canTransition,
  nextPhaseForBridge,
  type ScheduledJobData,
} from '@repo/lifecycle';
import { getTelemetryMeter } from '@repo/telemetry';
import { SAGA_PLAN_STEP_NAME } from '@repo/utils';
import { Queue } from 'bullmq';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { withPowerChangeSource } from 'src/devices/device-status-effects/power-change-source';
import { withTransitionCause } from 'src/devices/device-status-effects/transition-cause';
import { JOB_EVENT_RECORDED } from 'src/events/events.types';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import {
  emitLifecycleOutcome,
  failureReason,
  jobDurationMs,
  type LifecycleFailureCause,
} from 'src/lifecycle/lifecycle-outcome-events';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ReservationRecord } from 'src/reservations/reservation.record';
import { createDeviceLifecycleTransitionsCounter } from 'src/telemetry/domain-metrics';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LifecyclePreparationService, RescueBootTargetSchema } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import { jobBlockedDetail, zctrlTimestampToDate, type JobCompletedData } from 'src/zctrl/types/queue.types';
import { z } from 'zod';
import { Logger } from '../../common/decorators/logger.decorator';
import { getErrorMessage } from '../../common/error-utils';
import { LoggerService } from '../../logger/logger.service';
import { EAST_WEST_FAILED_CUSTOMER_ERROR } from '../cluster-network.service';
import { endOpenRentalWithRevocation } from '../end-open-rental';
import { LifecycleService } from '../lifecycle.service';

const PHONE_HOME_DEADLINE_MS = 30 * 60 * 1000;

const RescueRebootPayloadSchema = z.object({ rescue: RescueBootTargetSchema });

const PROVISION_FAMILY: ReadonlySet<JobType> = new Set([JobType.Provision, JobType.Reprovision]);

const REQUEST_PHASE_STUCK_MS = 15 * 60 * 1000;
const DISPATCHED_STUCK_MS = 30 * 60 * 1000;
const RUNNING_IDLE_STUCK_MS = 2 * 60 * 60 * 1000;
const STEP_DEADLINE_MAX_AFTER_EVENT_MS = 24 * 60 * 60 * 1000;
const SCHEDULED_RESUME_GRACE_MS = 30 * 60 * 1000;
const DEADLINE_SWEEP_GRACE_MS = 15 * 60 * 1000;
const PHONE_HOME_SAGA_NAME = 'phone_home';
export const FABRIC_HOLD_STUCK_MS = 60 * 60 * 1000;
export const STUCK_SWEEP_PAGE_SIZE = 500;

interface RunningActivity {
  lastEventAt?: Date;
  stepDeadlineAt?: Date;
}

interface StuckVerdict {
  to: typeof LifecycleJobPhase.FAILED | typeof LifecycleJobPhase.ABORTED;
  reason: string;
}

/** `lost`: the row left the phase this handler read before the save, so nothing was written and no side effect ran. */
type TransitionOutcome = 'applied' | 'skipped' | 'lost';

type ServerStatusWrite = { lifecycleStatus?: ServerLifecycleStatus; powerStatus?: ServerPowerStatus | null };

@Injectable()
export class LifecycleInboundService {
  // Counted only when the deadline transition actually applies — a raced
  // no-op claim is not a timeout.
  private readonly watchdogTimeouts = getTelemetryMeter('brokkr-hub').createCounter(
    'brokkr.lifecycle.watchdog_timeouts',
    { description: 'Lifecycle watchdog deadlines that fired and failed a job' },
  );

  // Same instrument the consumer and phone-home use: engine-owned FAILED/
  // INVENTORY writes must land in this series or they go unalerted.
  private readonly lifecycleTransitions = createDeviceLifecycleTransitionsCounter();

  constructor(
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    @InjectQueue(LIFECYCLE_WATCHDOG_QUEUE) private readonly watchdogQueue: Queue<ScheduledJobData>,
    private readonly prisma: PrismaClient,
    private readonly lifecycleService: LifecycleService,
    private readonly deviceTokensService: DeviceTokensService,
    private readonly notifications: NotificationPublisherService,
    private readonly redisPubSub: RedisPubSubService,
    private readonly deviceRecordPublisher: DeviceRecordPublisher,
    @Logger(LifecycleInboundService.name) private readonly logger: LoggerService,
    private readonly deviceTelemetrySync: DeviceTelemetrySync,
    private readonly lifecyclePrep: LifecyclePreparationService,
  ) {
    // Pre-register at zero: increase()/rate() can't see a series' birth, so the first
    // engine-written FAILED transition post-restart would never fire the saga-failures alert.
    this.lifecycleTransitions.add(0, { to_status: ServerLifecycleStatus.FAILED, source: 'lifecycle_engine' });
  }

  private static readonly STAMP_DRIFT_TOLERANCE_MS = 24 * 60 * 60 * 1000;

  /** A zone controller stamp is only ever a moment ago; anything a day out means the unit changed on the
   *  wire again, which is worth a line in the log rather than silent decades-off audit rows. */
  private zctrlStamp(seconds: number, planId: string): Date {
    const at = zctrlTimestampToDate(seconds);
    const drift = Math.abs(Date.now() - at.getTime());
    if (drift > LifecycleInboundService.STAMP_DRIFT_TOLERANCE_MS) {
      this.logger.warn(
        `zone controller timestamp ${seconds} for plan ${planId} resolves to ${at.toISOString()}, ${Math.round(drift / 86_400_000)}d from now — check the wire unit`,
      );
    }
    return at;
  }

  async applyStepResult(data: JobResultEnvelope): Promise<boolean> {
    const job = await this.loadJob(data.plan_id);
    if (!job) return false;

    await LifecycleJobRecord.appendEvent({
      jobId: job.data.id,
      sagaName: data.action_type,
      stepName: data.step_name,
      // the lock wait step carries no zone controller label, so its row names what the job waits on
      operation: data.event_type === 'job_blocked' ? jobBlockedDetail(data.result) : (data.operation ?? null),
      eventType: data.event_type,
      status: data.status,
      result: this.toJson(data.result),
      error: data.error?.message ?? null,
      attempt: data.attempt,
      deadlineAt: data.deadline_at_ms != null ? new Date(data.deadline_at_ms) : null,
      // this app compiles the protocol schema without strictNullChecks, so it types code and message as optional
      warning: data.warning ? { code: data.warning.code, message: data.warning.message } : null,
      occurredAt: this.zctrlStamp(data.timestamp, data.plan_id),
    });

    const { job: settled, outcome } = await this.transitionFromFreshPhase(
      job,
      data.plan_id,
      data.error?.message,
      (phase) => nextPhaseForBridge(job.data.jobType, phase, data.event_type, data.status, data.step_name),
    );
    if (settled && outcome !== 'lost') {
      await this.publishJobEvent(
        settled.data.id,
        settled.data.deviceId,
        settled.data.deploymentId,
        settled.data.organizationId,
        settled.data.phase,
      );
    }
    return true;
  }

  async applyJobCompleted(data: JobCompletedData): Promise<boolean> {
    const job = await this.loadJob(data.plan_id);
    if (!job) return false;

    await LifecycleJobRecord.appendEvent({
      jobId: job.data.id,
      sagaName: data.saga_name,
      stepName: '(saga)',
      eventType: 'job_completed',
      status: data.status,
      error: data.error?.message ?? null,
      occurredAt: this.zctrlStamp(data.timestamp, data.plan_id),
    });

    const {
      job: settled,
      outcome,
      target,
    } = await this.transitionFromFreshPhase(job, data.plan_id, data.error?.message, (phase) =>
      nextPhaseForBridge(job.data.jobType, phase, 'job_completed', data.status, SAGA_PLAN_STEP_NAME),
    );
    if (!settled) return true;
    if (
      outcome === 'skipped' &&
      target === LifecycleJobPhase.COMPLETED &&
      settled.data.jobType === JobType.Deprovision &&
      settled.data.phase !== LifecycleJobPhase.REQUESTED &&
      settled.data.phase !== LifecycleJobPhase.ABORTED
    ) {
      await this.ensureDeploymentEnded(settled);
    }
    if (outcome !== 'lost') {
      await this.publishJobEvent(
        settled.data.id,
        settled.data.deviceId,
        settled.data.deploymentId,
        settled.data.organizationId,
        settled.data.phase,
      );
    }
    return true;
  }

  async applyPhoneHome(deviceId: string): Promise<void> {
    const job: LifecycleJobRecord | null = await LifecycleJobRecord.findOneUnscoped({
      where: { deviceId, phase: LifecycleJobPhase.AWAITING_PHONE_HOME },
    });
    if (!job) return;

    await LifecycleJobRecord.appendEvent({
      jobId: job.data.id,
      sagaName: PHONE_HOME_SAGA_NAME,
      stepName: 'phone_home',
      operation: PHONE_HOME_OPERATION,
      eventType: PHONE_HOME_EVENT_TYPE,
      status: 'complete',
      occurredAt: new Date(),
    });

    if ((await this.transition(job, LifecycleJobPhase.COMPLETED)) === 'applied') {
      await this.publishJobEvent(
        job.data.id,
        job.data.deviceId,
        job.data.deploymentId,
        job.data.organizationId,
        LifecycleJobPhase.COMPLETED,
      );
    }
  }

  async checkPhoneHomeDeadline(jobId: string): Promise<void> {
    const job = await this.loadJob(jobId);
    if (!job || job.data.phase !== LifecycleJobPhase.AWAITING_PHONE_HOME) return;

    if (await this.deployedOsAlreadyPhonedHome(job)) {
      this.logger.warn(
        `Phone-home watchdog: device ${job.data.deviceId} is PROVISIONED but job ${jobId} never saw the callback — completing instead of failing`,
      );
      await LifecycleJobRecord.appendEvent({
        jobId: job.data.id,
        sagaName: PHONE_HOME_SAGA_NAME,
        stepName: 'phone_home',
        operation: PHONE_HOME_OPERATION,
        eventType: PHONE_HOME_EVENT_TYPE,
        status: 'complete',
        occurredAt: new Date(),
      });
      if ((await this.transition(job, LifecycleJobPhase.COMPLETED)) === 'applied') {
        await this.publishJobEvent(
          job.data.id,
          job.data.deviceId,
          job.data.deploymentId,
          job.data.organizationId,
          LifecycleJobPhase.COMPLETED,
        );
      }
      return;
    }

    this.logger.warn(`Phone-home deadline exceeded for job ${jobId} (device ${job.data.deviceId}) — failing`);
    await LifecycleJobRecord.appendEvent({
      jobId: job.data.id,
      sagaName: PHONE_HOME_SAGA_NAME,
      stepName: 'phone_home',
      operation: PHONE_HOME_OPERATION,
      eventType: PHONE_HOME_EVENT_TYPE,
      status: 'failed',
      error: 'phone-home deadline exceeded',
      occurredAt: new Date(),
    });

    if (
      (await this.transition(job, LifecycleJobPhase.FAILED, 'phone-home deadline exceeded', 'deadline_exceeded')) ===
      'applied'
    ) {
      this.watchdogTimeouts.add(1);
      await this.publishJobEvent(
        job.data.id,
        job.data.deviceId,
        job.data.deploymentId,
        job.data.organizationId,
        LifecycleJobPhase.FAILED,
      );
    }
  }

  private async deployedOsAlreadyPhonedHome(job: LifecycleJobRecord): Promise<boolean> {
    const { deviceId, jobType } = job.data;
    if (!deviceId) return false;
    if (jobType !== JobType.Provision && jobType !== JobType.Reprovision) return false;
    const server = await this.prisma.server.findUnique({
      where: { deviceId },
      select: { lifecycleStatus: true },
    });
    return server?.lifecycleStatus === ServerLifecycleStatus.PROVISIONED;
  }

  async checkPowerSagaDeadline(jobId: string): Promise<void> {
    const isPending = (job: LifecycleJobRecord) =>
      job.data.phase === LifecycleJobPhase.DISPATCHED || job.data.phase === LifecycleJobPhase.RUNNING;
    let job = await this.loadJob(jobId);
    if (!job || !isPending(job)) return;

    let outcome = await this.transition(
      job,
      LifecycleJobPhase.FAILED,
      'power saga deadline exceeded',
      'deadline_exceeded',
    );
    if (outcome === 'lost') {
      // the one-shot watchdog is not re-armed, so a step result that moved the job forward must not swallow the deadline
      job = await this.loadJob(jobId);
      if (!job || !isPending(job)) return;
      outcome = await this.transition(
        job,
        LifecycleJobPhase.FAILED,
        'power saga deadline exceeded',
        'deadline_exceeded',
      );
      if (outcome === 'lost') {
        this.logger.error(`Job ${jobId} changed phase again while failing it at the power deadline; dropping it`);
      }
    }
    if (outcome !== 'applied') return;

    await LifecycleJobRecord.appendEvent({
      jobId: job.data.id,
      sagaName: 'power_watchdog',
      stepName: 'power_watchdog',
      operation: POWER_WATCHDOG_OPERATION,
      eventType: POWER_WATCHDOG_EVENT_TYPE,
      status: 'failed',
      error: 'power saga deadline exceeded',
      occurredAt: new Date(),
    });
    this.watchdogTimeouts.add(1);
    await this.publishJobEvent(
      job.data.id,
      job.data.deviceId,
      job.data.deploymentId,
      job.data.organizationId,
      LifecycleJobPhase.FAILED,
    );
  }

  // same settle sequence as sweepIfStuck; kept apart because the sweep also fails jobs and blames a deadline
  async recordPlanCancelled(planId: string, reason: string): Promise<boolean> {
    const job = await this.loadJob(planId);
    if (!job) return false;
    const from = job.data.phase;
    if (!canTransition(from, LifecycleJobPhase.ABORTED)) {
      this.logger.log(`Plan cancel: job ${job.data.id} is ${from}, nothing to abort`);
      return false;
    }

    const claimed = await LifecycleJobRecord.claimTransition(job.data.id, from, LifecycleJobPhase.ABORTED, reason);
    if (!claimed) {
      this.logger.log(`Plan cancel: job ${job.data.id} left ${from} before the cancel was recorded`);
      return false;
    }
    job.abort(reason);

    await LifecycleJobRecord.appendEvent({
      jobId: job.data.id,
      sagaName: 'plan_cancel',
      stepName: 'plan_cancel',
      operation: PLAN_CANCEL_OPERATION,
      eventType: PLAN_CANCEL_EVENT_TYPE,
      status: 'cancelled',
      error: reason,
      occurredAt: new Date(),
    });
    await this.publishJobEvent(
      job.data.id,
      job.data.deviceId,
      job.data.deploymentId,
      job.data.organizationId,
      LifecycleJobPhase.ABORTED,
    );

    if (from === LifecycleJobPhase.SCHEDULED && job.data.deploymentId && job.data.organizationId) {
      await DeploymentRecord.clearScheduledInterruption(job.data.deploymentId, job.data.organizationId);
    }

    await this.applySideEffects(job, LifecycleJobPhase.ABORTED);
    this.emitForPhase(job, LifecycleJobPhase.ABORTED, 'dispatch_failed');
    await this.settleTakeover(job, LifecycleJobPhase.ABORTED);
    this.logger.warn(`Plan cancel: job ${job.data.id} (${job.data.jobType}) ${from} → ABORTED: ${reason}`);
    return true;
  }

  async sweepStuckJobs(): Promise<number> {
    let swept = 0;
    let cursorId: string | undefined;

    for (;;) {
      const page: LifecycleJobRecord[] = await LifecycleJobRecord.findManyUnscoped({
        where: { phase: { notIn: [...TERMINAL_PHASES] } },
        orderBy: { id: 'asc' },
        take: STUCK_SWEEP_PAGE_SIZE,
        ...(cursorId !== undefined ? { skip: 1, cursor: { id: cursorId } } : {}),
      });
      if (page.length === 0) break;
      cursorId = page[page.length - 1].data.id;

      const runningIds = page.filter((job) => job.data.phase === LifecycleJobPhase.RUNNING).map((job) => job.data.id);
      const activityByJob = await this.loadRunningActivity(runningIds);
      const evictionByTakeover = await this.loadEvictions(page);

      for (const job of page) {
        try {
          if (await this.sweepIfStuck(job, activityByJob, evictionByTakeover)) swept++;
        } catch (error) {
          this.logger.error(`Stuck sweep failed for job ${job.data.id}: ${getErrorMessage(error)}`);
        }
      }

      if (page.length < STUCK_SWEEP_PAGE_SIZE) break;
    }
    return swept + (await this.endStaleFabricHolds());
  }

  // A partition result that never comes (a lost job, a zone controller down for hours) would hold the provision, its
  // rental and its reservation forever. One resume first catches a result a hub restart lost.
  private async endStaleFabricHolds(): Promise<number> {
    let stale: LifecycleJobRecord[];
    try {
      stale = await LifecycleJobRecord.findManyUnscoped({
        where: { ...fabricHoldWhere, updatedAt: { lt: new Date(Date.now() - FABRIC_HOLD_STUCK_MS) } },
        orderBy: { id: 'asc' },
        take: STUCK_SWEEP_PAGE_SIZE,
      });
    } catch (error) {
      this.logger.error(`Stuck sweep could not list the fabric holds: ${getErrorMessage(error)}`);
      return 0;
    }
    let ended = 0;
    for (const job of stale) {
      try {
        if (await this.endStaleFabricHold(job)) ended++;
      } catch (error) {
        this.logger.error(`Stuck sweep failed to end the fabric hold of job ${job.data.id}: ${getErrorMessage(error)}`);
      }
    }
    return ended;
  }

  private async endStaleFabricHold(job: LifecycleJobRecord): Promise<boolean> {
    const jobId = job.data.id;
    const waited = `${Math.round(FABRIC_HOLD_STUCK_MS / 60_000)} minutes`;
    try {
      if (await this.lifecycleService.resumeDeferred(jobId)) {
        this.logger.warn(`Stuck sweep: provision ${jobId} had its InfiniBand partition after ${waited}; resumed it`);
        return false;
      }
    } catch (error) {
      this.logger.warn(`Stuck sweep: resuming the held provision ${jobId} failed: ${getErrorMessage(error)}`);
    }
    if (!(await this.lifecycleService.abortDeferred(jobId, EAST_WEST_FAILED_CUSTOMER_ERROR))) return false;

    const reason = `no InfiniBand partition result within ${waited}`;
    await LifecycleJobRecord.appendEvent({
      jobId,
      sagaName: 'stuck_sweep',
      stepName: 'stuck_sweep',
      operation: STUCK_SWEEP_OPERATION,
      eventType: STUCK_SWEEP_EVENT_TYPE,
      status: 'failed',
      error: reason,
      occurredAt: new Date(),
    });
    await this.publishJobEvent(
      jobId,
      job.data.deviceId,
      job.data.deploymentId,
      job.data.organizationId,
      LifecycleJobPhase.ABORTED,
    );
    this.logger.warn(
      `Stuck sweep: provision ${jobId} (deployment ${job.data.deploymentId}) DEFERRED → ABORTED: ${reason}`,
    );
    return true;
  }

  private async loadRunningActivity(jobIds: string[]): Promise<Map<string, RunningActivity>> {
    const byJob = new Map<string, RunningActivity>();
    if (jobIds.length === 0) return byJob;
    const [grouped, newestSteps] = await Promise.all([
      this.prisma.lifecycleJobEvent.groupBy({
        by: ['jobId'],
        where: { jobId: { in: jobIds } },
        _max: { recordedAt: true },
      }),
      // the hub's own phone-home deadline has its own watchdog and sweep arm
      this.prisma.lifecycleJobEvent.findMany({
        where: { jobId: { in: jobIds }, sagaName: { not: PHONE_HOME_SAGA_NAME } },
        orderBy: [{ jobId: 'asc' }, { recordedAt: 'desc' }, { occurredAt: 'desc' }],
        distinct: ['jobId'],
        select: { jobId: true, deadlineAt: true, recordedAt: true },
      }),
    ]);
    for (const row of grouped) {
      if (row._max.recordedAt) byJob.set(row.jobId, { lastEventAt: row._max.recordedAt });
    }
    for (const row of newestSteps) {
      if (!row.deadlineAt || Number.isNaN(row.deadlineAt.getTime())) continue;
      // a deadline far past its own event is a wire fault; the hub's ingest clock bounds it, not the sender's stamp
      const latestAllowed = row.recordedAt.getTime() + STEP_DEADLINE_MAX_AFTER_EVENT_MS;
      const stepDeadlineAt = new Date(Math.min(row.deadlineAt.getTime(), latestAllowed));
      byJob.set(row.jobId, { ...byJob.get(row.jobId), stepDeadlineAt });
    }
    return byJob;
  }

  private async loadEvictions(jobs: LifecycleJobRecord[]): Promise<Map<string, LifecycleJobRecord>> {
    const waitingIds = jobs
      .filter(({ data }) => data.jobType === JobType.Provision && data.phase === LifecycleJobPhase.REQUESTED)
      .map(({ data }) => data.id);
    const byTakeover = new Map<string, LifecycleJobRecord>();
    if (waitingIds.length === 0) return byTakeover;
    const evictions: LifecycleJobRecord[] = await LifecycleJobRecord.findManyUnscoped({
      where: { linkedJobId: { in: waitingIds } },
    });
    for (const eviction of evictions) {
      if (eviction.data.linkedJobId) byTakeover.set(eviction.data.linkedJobId, eviction);
    }
    return byTakeover;
  }

  private async sweepIfStuck(
    job: LifecycleJobRecord,
    activityByJob: Map<string, RunningActivity>,
    evictionByTakeover: Map<string, LifecycleJobRecord>,
  ): Promise<boolean> {
    const verdict = this.stuckVerdict(job, activityByJob.get(job.data.id), evictionByTakeover.get(job.data.id));
    if (!verdict) return false;

    const from = job.data.phase;
    const claimed = await LifecycleJobRecord.claimTransition(job.data.id, from, verdict.to, verdict.reason);
    if (!claimed) return false;

    if (verdict.to === LifecycleJobPhase.FAILED) job.fail(verdict.reason);
    else job.abort(verdict.reason);

    await LifecycleJobRecord.appendEvent({
      jobId: job.data.id,
      sagaName: 'stuck_sweep',
      stepName: 'stuck_sweep',
      operation: STUCK_SWEEP_OPERATION,
      eventType: STUCK_SWEEP_EVENT_TYPE,
      status: 'failed',
      error: verdict.reason,
      occurredAt: new Date(),
    });
    await this.publishJobEvent(
      job.data.id,
      job.data.deviceId,
      job.data.deploymentId,
      job.data.organizationId,
      verdict.to,
    );

    if (from === LifecycleJobPhase.SCHEDULED && job.data.deploymentId && job.data.organizationId) {
      await DeploymentRecord.clearScheduledInterruption(job.data.deploymentId, job.data.organizationId);
    }

    await this.applySideEffects(job, verdict.to);
    this.emitForPhase(job, verdict.to, 'deadline_exceeded');
    await this.settleTakeover(job, verdict.to);
    this.logger.warn(
      `Stuck sweep: job ${job.data.id} (${job.data.jobType}) ${from} → ${verdict.to}: ${verdict.reason}`,
    );
    return true;
  }

  private stuckVerdict(
    job: LifecycleJobRecord,
    activity: RunningActivity | undefined,
    eviction: LifecycleJobRecord | undefined,
  ): StuckVerdict | null {
    const now = Date.now();
    const { phase, updatedAt, scheduledAt, phoneHomeDeadline } = job.data;

    switch (phase) {
      case LifecycleJobPhase.REQUESTED:
      case LifecycleJobPhase.AUTHORIZING: {
        // The eviction has its own limits and aborts its takeover when it hits one, so the takeover's limit starts after it.
        if (eviction && !TERMINAL_PHASES.has(eviction.data.phase)) return null;
        const idleSince = Math.max(updatedAt.getTime(), eviction?.data.updatedAt.getTime() ?? 0);
        if (now - idleSince < REQUEST_PHASE_STUCK_MS) return null;
        return { to: LifecycleJobPhase.ABORTED, reason: `stuck in ${phase}: request never dispatched` };
      }

      case LifecycleJobPhase.SCHEDULED: {
        const resumeDue = (scheduledAt ?? updatedAt).getTime() + SCHEDULED_RESUME_GRACE_MS;
        if (now < resumeDue) return null;
        return { to: LifecycleJobPhase.ABORTED, reason: 'grace timer never resumed the job' };
      }

      case LifecycleJobPhase.DISPATCHED:
        if (now - updatedAt.getTime() < DISPATCHED_STUCK_MS) return null;
        return { to: LifecycleJobPhase.FAILED, reason: 'no zone controller response after dispatch' };

      case LifecycleJobPhase.RUNNING: {
        // a wait step that declared its deadline is judged by it, not by the idle window
        if (activity?.stepDeadlineAt) {
          if (now < activity.stepDeadlineAt.getTime() + DEADLINE_SWEEP_GRACE_MS) return null;
          return {
            to: LifecycleJobPhase.FAILED,
            reason: 'step deadline passed with no zone controller activity',
          };
        }
        if (now - updatedAt.getTime() < RUNNING_IDLE_STUCK_MS) return null;
        const lastEventAt = activity?.lastEventAt;
        if (lastEventAt && now - lastEventAt.getTime() < RUNNING_IDLE_STUCK_MS) return null;
        return { to: LifecycleJobPhase.FAILED, reason: 'no zone controller activity while running' };
      }

      case LifecycleJobPhase.AWAITING_PHONE_HOME: {
        const deadline = phoneHomeDeadline?.getTime() ?? updatedAt.getTime() + PHONE_HOME_DEADLINE_MS;
        if (now < deadline + DEADLINE_SWEEP_GRACE_MS) return null;
        return { to: LifecycleJobPhase.FAILED, reason: 'phone-home deadline exceeded' };
      }

      default:
        return null;
    }
  }

  private async publishJobEvent(
    jobId: string,
    deviceId: string | null,
    deploymentId: string | null,
    organizationId: string | null,
    phase: string | null,
  ): Promise<void> {
    if (deviceId === null) return;
    try {
      const device = await this.prisma.device.findUnique({ where: { id: deviceId }, select: { supplierId: true } });
      await this.redisPubSub.publish({
        type: JOB_EVENT_RECORDED,
        deviceId,
        deploymentId,
        organizationId,
        supplierId: device?.supplierId ?? null,
        jobId,
        phase,
      });
    } catch (error) {
      this.logger.warn(`Failed to publish job event for ${jobId}: ${getErrorMessage(error)}`);
    }
  }

  private async loadJob(planId: string): Promise<LifecycleJobRecord | null> {
    const job: LifecycleJobRecord | null = await LifecycleJobRecord.findByIdUnscoped(planId);
    if (!job) {
      this.logger.debug(`No LifecycleJob for plan_id ${planId}; caller handles it`);
    }
    return job;
  }

  /** One reload after a lost save: the newer phase may already make the move moot, or still need it (job.completed behind a step result). */
  private async transitionFromFreshPhase(
    job: LifecycleJobRecord,
    planId: string,
    error: string | undefined,
    deriveTarget: (phase: LifecycleJobPhase) => LifecycleJobPhase | null,
  ): Promise<{ job: LifecycleJobRecord | null; outcome: TransitionOutcome; target: LifecycleJobPhase | null }> {
    const target = deriveTarget(job.data.phase);
    const outcome = await this.transition(job, target, error);
    if (outcome !== 'lost') return { job, outcome, target };

    const reloaded = await this.loadJob(planId);
    if (!reloaded) return { job: null, outcome: 'skipped', target };
    const retryTarget = deriveTarget(reloaded.data.phase);
    const retried = await this.transition(reloaded, retryTarget, error);
    if (retried === 'lost') {
      this.logger.error(`Job ${planId} changed phase again while retrying an inbound transition; dropping it`);
    }
    return { job: reloaded, outcome: retried, target: retryTarget };
  }

  private async transition(
    job: LifecycleJobRecord,
    target: LifecycleJobPhase | null,
    error?: string,
    cause: LifecycleFailureCause = 'bridge_failed',
  ): Promise<TransitionOutcome> {
    if (!target || target === job.data.phase) return 'skipped';
    if (TERMINAL_PHASES.has(job.data.phase)) {
      this.logger.warn(`Ignoring ${target} for terminal job ${job.data.id} (${job.data.phase})`);
      return 'skipped';
    }

    // A plan_id only exists after the DISPATCHED save — a result for a REQUESTED job signals corruption, not progress.
    if (job.data.phase === LifecycleJobPhase.REQUESTED) {
      this.logger.error(`Ignoring ${target} for job ${job.data.id}: result arrived while still REQUESTED`);
      return 'skipped';
    }

    let recordPhoneHomeComplete = false;
    if (target === LifecycleJobPhase.AWAITING_PHONE_HOME && (await this.deployedOsAlreadyPhonedHome(job))) {
      this.logger.warn(
        `Job ${job.data.id}: device ${job.data.deviceId} already PROVISIONED at saga completion — completing without a phone-home wait`,
      );
      target = LifecycleJobPhase.COMPLETED;
      recordPhoneHomeComplete = true;
    }

    // CAS must guard on the phase as read, before the normalization below mutates it.
    const fromPhase = job.data.phase;

    if (fromPhase === LifecycleJobPhase.AWAITING_PHONE_HOME && TERMINAL_PHASES.has(target)) {
      const failError = target === LifecycleJobPhase.FAILED ? (error ?? 'zone controller reported failure') : error;
      const claimed = await LifecycleJobRecord.claimTransition(job.data.id, fromPhase, target, failError);
      if (!claimed) return 'skipped';
      if (target === LifecycleJobPhase.COMPLETED) job.complete();
      else job.fail(failError!);

      await this.applySideEffects(job, target);
      this.emitForPhase(job, target, cause);
      await this.settleTakeover(job, target);
      return 'applied';
    }

    // Zone controller results are facts about work already done, so the job is at least DISPATCHED: SCHEDULED/AUTHORIZING means a resume retry rewound it after a partial dispatch (re-walk forward edges); job.completed can also arrive before any stage_changed.
    if (job.data.phase === LifecycleJobPhase.SCHEDULED) job.authorize();
    if (job.data.phase === LifecycleJobPhase.AUTHORIZING) job.dispatch();

    switch (target) {
      case LifecycleJobPhase.RUNNING:
        job.beginRunning();
        break;
      case LifecycleJobPhase.AWAITING_PHONE_HOME:
        if (job.data.phase === LifecycleJobPhase.DISPATCHED) job.beginRunning();
        job.awaitPhoneHome(new Date(Date.now() + PHONE_HOME_DEADLINE_MS));
        break;
      case LifecycleJobPhase.COMPLETED:
        if (job.data.phase === LifecycleJobPhase.DISPATCHED) job.beginRunning();
        job.complete();
        break;
      case LifecycleJobPhase.FAILED:
        job.fail(error ?? 'zone controller reported failure');
        break;
      default:
        return 'skipped';
    }
    if (!(await job.saveFromPhase(fromPhase))) {
      this.logger.warn(`Job ${job.data.id} left ${fromPhase} before ${target} was saved`);
      return 'lost';
    }

    if (recordPhoneHomeComplete) {
      await LifecycleJobRecord.appendEvent({
        jobId: job.data.id,
        sagaName: PHONE_HOME_SAGA_NAME,
        stepName: 'phone_home',
        operation: PHONE_HOME_OPERATION,
        eventType: PHONE_HOME_EVENT_TYPE,
        status: 'complete',
        occurredAt: new Date(),
      });
    }

    await this.applySideEffects(job, target);
    this.emitForPhase(job, target, cause);
    await this.settleTakeover(job, target);

    if (target === LifecycleJobPhase.AWAITING_PHONE_HOME) {
      await this.watchdogQueue.add(
        PHONE_HOME_WATCHDOG_JOB,
        { jobId: job.data.id },
        { delay: PHONE_HOME_DEADLINE_MS, jobId: job.data.id },
      );
      // the watchdog goes first, so a failed append cannot leave the wait without its deadline
      await LifecycleJobRecord.appendEvent({
        jobId: job.data.id,
        sagaName: PHONE_HOME_SAGA_NAME,
        stepName: 'phone_home',
        operation: PHONE_HOME_OPERATION,
        eventType: PHONE_HOME_EVENT_TYPE,
        status: 'running',
        deadlineAt: job.data.phoneHomeDeadline,
        occurredAt: new Date(),
      });
    }
    return 'applied';
  }

  private async applySideEffects(job: LifecycleJobRecord, phase: LifecycleJobPhase): Promise<void> {
    const deviceId = job.data.deviceId;
    if (!deviceId) return;
    const jobType = job.data.jobType;
    if (SYSTEM_JOB_TYPES.has(jobType)) return;

    if (jobType === JobType.Reboot && (phase === LifecycleJobPhase.FAILED || phase === LifecycleJobPhase.ABORTED)) {
      const payload = RescueRebootPayloadSchema.safeParse(job.data.payload);
      if (payload.success) await this.lifecyclePrep.revertRescueBootTarget(deviceId, job.data.id, payload.data.rescue);
    }

    if (phase === LifecycleJobPhase.FAILED) {
      const write: ServerStatusWrite =
        jobType === JobType.Reboot || jobType === JobType.PowerOn || jobType === JobType.PowerOff
          ? { powerStatus: null }
          : { lifecycleStatus: ServerLifecycleStatus.FAILED };
      await this.writeServer(deviceId, job.data.id, write);
      if (jobType === JobType.Deprovision && job.data.scheduledAt && job.data.deploymentId && job.data.organizationId) {
        await DeploymentRecord.clearScheduledInterruption(job.data.deploymentId, job.data.organizationId);
      }
      return;
    }

    if (phase === LifecycleJobPhase.COMPLETED) {
      if (jobType === JobType.Deprovision) {
        await this.writeServer(deviceId, job.data.id, { lifecycleStatus: ServerLifecycleStatus.INVENTORY });
        await this.ensureDeploymentEnded(job);
        return;
      }
      if (jobType === JobType.PowerOff) {
        await this.writeServer(deviceId, job.data.id, { powerStatus: ServerPowerStatus.Off });
        return;
      }
      if (jobType === JobType.PowerOn) {
        await this.writeServer(deviceId, job.data.id, { powerStatus: ServerPowerStatus.On });
        return;
      }
    }
  }

  private async ensureDeploymentEnded(job: LifecycleJobRecord): Promise<void> {
    let { deploymentId, organizationId } = job.data;
    // Lifecycle-only wipe jobs carry null deploymentId; still converge if a rental raced in mid-job.
    if (!deploymentId || !organizationId) {
      const raced = await DeploymentRecord.findAggregateUnscoped({
        where: { endDate: null, server: { deviceId: job.data.deviceId } },
      });
      if (!raced) return;
      deploymentId = raced.id;
      organizationId = raced.customerId;
    }
    const record: DeploymentRecord | null = await DeploymentRecord.findOneUnscoped({
      where: { id: deploymentId, customerId: organizationId },
    });
    if (!record) return;
    const wasOpen = !record.data.endDate;
    if (!wasOpen && !record.data.reservationId) return;
    try {
      if (wasOpen) {
        await endOpenRentalWithRevocation(this.deviceTokensService, record, {
          deviceId: job.data.deviceId,
          note: `Deployment ended by deprovision job ${job.data.id} (completion converge)`,
          notifications: this.notifications,
          warn: (message) => this.logger.warn(message),
        });
      } else {
        const reservationId = record.data.reservationId;
        if (!reservationId) return;
        await this.prisma.$transaction(async (tx) => {
          await ReservationRecord.endActiveByIdUnscoped(reservationId, tx);
        });
      }
    } catch (error) {
      this.logger.error(
        `Deprovision ${job.data.id}: failed to converge rental end for deployment ${deploymentId}: ${getErrorMessage(error)}`,
      );
      return;
    }
    if (wasOpen) {
      this.logger.warn(`Deprovision ${job.data.id}: deployment ${deploymentId} still active at completion — ended it`);
    }
  }

  private async writeServer(deviceId: string, jobId: string, write: ServerStatusWrite): Promise<void> {
    // Only a write that itself fails the server names this job as the transition's cause (see withTransitionCause).
    const cause = write.lifecycleStatus === ServerLifecycleStatus.FAILED ? { jobId } : null;
    await withTransitionCause(cause, () =>
      withPowerChangeSource('lifecycle', async () => {
        const newStatus = write.lifecycleStatus;
        // Detect a real transition atomically for the metric: the conditional updateMany
        // matches (count 1) only on an actual change, so a re-write can't double-count.
        let transitioned = false;
        if (newStatus !== undefined) {
          // First-write detection must be atomic: the unique deviceId lets exactly one
          // concurrent creator win createMany; the rest fall to the conditional change check.
          const { count: created } = await this.prisma.server.createMany({
            data: [{ deviceId, ...write, lifecycleStatus: newStatus }],
            skipDuplicates: true,
          });
          transitioned = created === 1;
          if (!transitioned) {
            const { count } = await this.prisma.server.updateMany({
              where: { deviceId, lifecycleStatus: { not: newStatus } },
              data: { lifecycleStatus: newStatus },
            });
            transitioned = count === 1;
          }
          // Count before the auxiliary write: the status already landed, and an upsert
          // failure would otherwise strand the transition forever (retry detects nothing).
          if (transitioned) {
            this.lifecycleTransitions.add(1, { to_status: newStatus, source: 'lifecycle_engine' });
          }
        }
        await this.prisma.device.update({
          where: { id: deviceId },
          data: { lastJobId: jobId, server: { upsert: { create: write, update: write } } },
        });
      }),
    );
    if (write.powerStatus !== undefined) this.deviceTelemetrySync.markDirty([deviceId]);
    if (write.lifecycleStatus !== undefined)
      await this.deviceRecordPublisher.republishBestEffort(
        this.logger,
        deviceId,
        `lifecycle ${write.lifecycleStatus}`,
        jobId,
      );
  }

  private async settleTakeover(job: LifecycleJobRecord, phase: LifecycleJobPhase): Promise<void> {
    if (job.data.jobType === JobType.Provision) {
      if (phase === LifecycleJobPhase.FAILED || phase === LifecycleJobPhase.ABORTED) {
        await this.lifecycleService.releaseTakeoverClaim(job.data.payload);
      }
      return;
    }
    const linkedJobId = job.data.linkedJobId;
    if (!linkedJobId || job.data.jobType !== JobType.Deprovision) return;

    if (phase === LifecycleJobPhase.COMPLETED) {
      await this.lifecycleService.enqueueLinkedProvision(linkedJobId);
      return;
    }
    if (phase === LifecycleJobPhase.FAILED || phase === LifecycleJobPhase.ABORTED) {
      await this.lifecycleService.abortLinkedProvision(
        linkedJobId,
        `outgoing deprovision ${job.data.id} ${phase}: ${job.data.error ?? 'eviction did not complete'}`,
      );
    }
  }

  private emitForPhase(job: LifecycleJobRecord, phase: LifecycleJobPhase, cause: LifecycleFailureCause): void {
    const jobType = job.data.jobType;
    const outcome = {
      jobId: job.data.id,
      jobType,
      deviceId: job.data.deviceId,
      deploymentId: job.data.deploymentId,
      organizationId: job.data.organizationId,
    };
    const reason = failureReason(phase, cause);
    emitLifecycleOutcome(this.eventBus, job, cause);

    if (phase === LifecycleJobPhase.COMPLETED) {
      if (jobType === JobType.Provision) {
        this.eventBus.emit('provision.completed', { ...outcome, durationMs: jobDurationMs(job) });
      } else if (jobType === JobType.Reprovision) this.eventBus.emit('reprovision.completed', outcome);
      else if (jobType === JobType.Deprovision) {
        this.eventBus.emit('deprovision.completed', outcome);
        if (job.data.scheduledAt && job.data.deploymentId) {
          this.eventBus.emit('deployment.interruption.completed', {
            deploymentId: job.data.deploymentId,
            organizationId: job.data.organizationId,
          });
        }
      }
      return;
    }

    if (phase === LifecycleJobPhase.FAILED && PROVISION_FAMILY.has(jobType)) {
      this.eventBus.emit('provision.failed', {
        ...outcome,
        reason,
        error: job.data.error ?? 'zone controller reported failure',
      });
      return;
    }

    if (phase === LifecycleJobPhase.FAILED && jobType === JobType.Deprovision) {
      this.eventBus.emit('deprovision.failed', {
        ...outcome,
        error: job.data.error ?? 'zone controller reported failure',
      });
      return;
    }

    if (phase === LifecycleJobPhase.ABORTED && PROVISION_FAMILY.has(jobType) && job.data.deploymentId) {
      this.eventBus.emit('provision.failed', { ...outcome, reason, error: job.data.error ?? 'lifecycle job aborted' });
    }
  }

  private toJson(value: Record<string, unknown> | null | undefined): Prisma.InputJsonValue | undefined {
    return value == null ? undefined : (value as Prisma.InputJsonValue);
  }
}
