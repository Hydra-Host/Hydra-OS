import {
  LifecycleGateDeferral,
  LifecycleGateRejection,
  PLUGIN_EVENT_BUS,
  type AbortDeferredOptions,
  type HydraOsEventMap,
  type HydraOsGateMap,
  type PluginEventBus,
} from '@hydrahost/plugin-sdk';
import { InjectQueue } from '@nestjs/bullmq';
import { BadRequestException, ConflictException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { MAINTENANCE_GATED_JOB_TYPES } from '@repo/api-client';
import {
  AdminLifecycleRequestStatus,
  AdminLifecycleRequestType,
  BillingFrequency,
  InterruptibleClaimStatus,
  JobType,
  LifecycleJobPhase,
  Prisma,
  RequestSource,
} from '@repo/database';
import { TRANSITIONAL_SERVER_POWER_STATUSES } from '@repo/device-domain';
import {
  DEFAULT_INTERRUPTIBLE_NOTICE_MS,
  FAIL_CLOSED_GATES,
  interruptibleEvictionRequiresApproval,
  LIFECYCLE_SCHEDULED_QUEUE,
  LIFECYCLE_WATCHDOG_QUEUE,
  LifecycleJobRecord,
  POWER_WATCHDOG_JOB,
  RESUME_SCHEDULED_JOB,
  START_LINKED_PROVISION_JOB,
  type ScheduledJobData,
  type SystemJobPayload,
  type SystemJobType,
} from '@repo/lifecycle';
import { provisionContractTypeWriteRejection } from '@repo/utils';
import { Queue } from 'bullmq';
import { Logger } from 'src/common/decorators/logger.decorator';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { withPowerChangeSource } from 'src/devices/device-status-effects/power-change-source';
import { emitLifecycleOutcome, failureReason } from 'src/lifecycle/lifecycle-outcome-events';
import { LoggerService } from 'src/logger/logger.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { deferringPlugin, GateUnavailableError, HostPluginGateBus } from 'src/plugin-host/host-plugin-gate-bus';
import { type BilledProvisionLine } from 'src/reservations/reservation-provisioning.service';
import { ReservationsService } from 'src/reservations/reservations.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { type RescueBootTarget } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import { ZctrlQueueService } from 'src/zctrl/queue/zctrl-queue.service';
import { z } from 'zod';
import { getErrorMessage } from '../common/error-utils';
import { ClusterNetworkService } from './cluster-network.service';
import { hasDeprovisionInFlight } from './deprovision-in-flight';
import { DeviceLifecycleClaim } from './device-lifecycle-claim';
import { endOpenRentalWithRevocation } from './end-open-rental';
import { MaintenanceGateService } from './maintenance-gate.service';
import { DeprovisionOperation } from './operations/deprovision.operation';
import { PowerControlOperation } from './operations/power-control.operation';
import {
  ProvisionOperation,
  ProvisionRequestSchema,
  type ProvisionContext,
  type ProvisionRequest,
} from './operations/provision.operation';
import { RebootOperation } from './operations/reboot.operation';
import {
  REPROVISION_ACTIVE_DEPLOYMENT_NOT_FOUND,
  ReprovisionOperation,
  type ReprovisionRequest,
} from './operations/reprovision.operation';

export interface RebootRequest {
  deviceId: string;
  deploymentId?: string | null;
  userId: string;
  organizationId: string | null;
  source: RequestSource;
  triggeredByEmail?: string;
  /** Set by a rescue toggle: the reboot applies this boot target and puts the prior one back if it fails. */
  rescue?: RescueBootTarget;
  /** Runs after the request is accepted and before the reboot is sent; a failure aborts the job. */
  prepare?: () => Promise<void>;
}

export interface PowerControlRequest extends Omit<RebootRequest, 'prepare'> {
  operation: 'on' | 'off';
}

export interface DeprovisionRequest {
  deviceId: string;
  userId: string;
  organizationId: string;
  source: RequestSource;
  triggeredByEmail?: string;
  gateOverride?: boolean;
  /** Checked under the device claim; omitted ends whichever rental of the organization is active. */
  expectedDeploymentId?: string;
}

export interface InterruptibleDeprovisionRequest extends Omit<DeprovisionRequest, 'expectedDeploymentId'> {
  interruptionWarningTime: number;
}

/** Lifecycle-only deprovision with no active deployment — no organization/billing context applies. */
export interface DeprovisionWithoutDeploymentRequest {
  deviceId: string;
  userId: string;
  source: RequestSource;
  triggeredByEmail?: string;
  /** `null` checks under the device claim that no rental is active. */
  expectedDeploymentId?: null;
}

/** Audit extras on the job payload; `retried*` are retry-only. `request.userId` stays the original owner. */
export interface LifecycleJobAudit {
  triggeredByEmail?: string;
  retriedFromJobId?: string;
  retriedBy?: string;
  retryReason?: string;
}

/** Set only by the operator adapter; skips the maintenance-window refusal and nothing else. */
export interface LifecycleRequestOptions {
  bypassMaintenanceGate?: boolean;
}

export interface InterruptibleProvisionInput {
  request: ProvisionRequest;
  deviceId: string;
  expectedDeploymentId?: string;
}

export interface InterruptibleProvisionResult {
  deprovisionJobId: string;
  incomingJobId: string;
  claimId: string;
}

export type InterruptibleProvisionRequestResult =
  | { status: 'pending_approval'; requestId: string }
  | ({ status: 'executing' } & InterruptibleProvisionResult);

const IncomingProvisionPayloadSchema = z.object({
  interruptible: z.literal(true),
  interruptibleClaimId: z.string(),
  request: ProvisionRequestSchema,
});
type IncomingProvisionPayload = z.infer<typeof IncomingProvisionPayloadSchema>;

const SCHEDULED_RESUME_ATTEMPTS = 5;
const SCHEDULED_RESUME_BACKOFF_MS = 30_000;
// Covers an ordinary request that holds the server, so a takeover seldom waits for the queue backoff.
const LINKED_PROVISION_CLAIM_WAIT_MS = 5_000;

const POWER_SAGA_DEADLINE_MS = 15 * 60 * 1000;

const POWER_FAMILY: ReadonlySet<JobType> = new Set([JobType.Reboot, JobType.PowerOn, JobType.PowerOff]);

interface PrepareResult {
  deploymentId?: string | null;
  reservationId?: string | null;
}

interface RunParams {
  jobType: JobType;
  deviceId: string;
  deploymentId?: string | null;
  organizationId: string | null;
  performedBy: string;
  source: RequestSource;
  triggeredByEmail?: string;
  payload: Prisma.JsonObject;
  prepare?: (jobId: string) => Promise<PrepareResult>;
  gate?: (jobId: string, override: boolean) => Promise<void>;
  gateOverride?: boolean;
  /** Runs after prepare; a reason parks the job in DEFERRED until whoever is waited on resumes it. */
  hold?: (jobId: string, prep: PrepareResult) => Promise<string | null>;
  dispatch: (jobId: string, prep: PrepareResult) => Promise<void>;
  bypassMaintenanceGate?: boolean;
  /** `null` expects no active rental; `undefined` skips the check. */
  expectedDeploymentId?: string | null;
}

type DeferralCause = HydraOsEventMap['lifecycle.deferred']['cause'];

type ProceedOutcome =
  | { outcome: 'dispatched' }
  | { outcome: 'deferred'; reason: string; cause: DeferralCause; deferredBy: string | null };

export type SystemJobSource = 'manual' | 'cron' | 'phone-home' | 'discovery';

interface RunSystemParams {
  jobType: SystemJobType;
  deviceId: string | null;
  zoneId: string;
  source: SystemJobSource;
  dispatch: (jobId: string) => Promise<void>;
}

@Injectable()
export class LifecycleService {
  constructor(
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    private readonly gateBus: HostPluginGateBus,
    @InjectQueue(LIFECYCLE_SCHEDULED_QUEUE) private readonly scheduledQueue: Queue<ScheduledJobData>,
    @InjectQueue(LIFECYCLE_WATCHDOG_QUEUE) private readonly watchdogQueue: Queue<ScheduledJobData>,
    private readonly rebootOperation: RebootOperation,
    private readonly powerControlOperation: PowerControlOperation,
    private readonly deprovisionOperation: DeprovisionOperation,
    private readonly reprovisionOperation: ReprovisionOperation,
    private readonly provisionOperation: ProvisionOperation,
    private readonly reservationsService: ReservationsService,
    private readonly clusterNetwork: ClusterNetworkService,
    private readonly maintenanceGate: MaintenanceGateService,
    private readonly zctrlQueue: ZctrlQueueService,
    private readonly deviceContext: DeviceContextService,
    private readonly deviceClaim: DeviceLifecycleClaim,
    private readonly deviceTokensService: DeviceTokensService,
    private readonly deviceRecordPublisher: DeviceRecordPublisher,
    private readonly notifications: NotificationPublisherService,
    @Logger(LifecycleService.name) private readonly logger: LoggerService,
  ) {
    for (const gate of FAIL_CLOSED_GATES) this.gateBus.markFailClosed(gate);
  }

  async requestReboot(input: RebootRequest, options?: LifecycleRequestOptions): Promise<LifecycleJobRecord> {
    const prepare = input.prepare;
    return this.run({
      jobType: JobType.Reboot,
      deviceId: input.deviceId,
      deploymentId: input.deploymentId,
      organizationId: input.organizationId,
      performedBy: input.userId,
      source: input.source,
      triggeredByEmail: input.triggeredByEmail,
      payload: input.rescue ? { rescue: input.rescue } : {},
      prepare: prepare
        ? async () => {
            await prepare();
            return {};
          }
        : undefined,
      dispatch: (jobId) => this.rebootOperation.dispatch(input.deviceId, jobId, input.rescue),
      bypassMaintenanceGate: options?.bypassMaintenanceGate,
    });
  }

  async requestPowerControl(
    input: PowerControlRequest,
    options?: LifecycleRequestOptions,
  ): Promise<LifecycleJobRecord> {
    return this.run({
      jobType: input.operation === 'on' ? JobType.PowerOn : JobType.PowerOff,
      deviceId: input.deviceId,
      deploymentId: input.deploymentId,
      organizationId: input.organizationId,
      performedBy: input.userId,
      source: input.source,
      triggeredByEmail: input.triggeredByEmail,
      payload: { operation: input.operation },
      dispatch: (jobId) => this.powerControlOperation.dispatch(input.deviceId, jobId, input.operation),
      bypassMaintenanceGate: options?.bypassMaintenanceGate,
    });
  }

  async requestProvision(input: ProvisionRequest): Promise<LifecycleJobRecord> {
    this.rejectNonReservedRollingProvision(input);
    await this.assertProvisionDeploymentNameAvailable(input.organizationId, input.deploymentName);
    const ctx = await this.provisionOperation.assembleContext(input);
    return this.runProvision(input, ctx);
  }

  // Operator entry (backs PLUGIN_LIFECYCLE_REQUESTS): skips the request-context identity check — the caller is an
  // operator-gated plugin acting for a validated identity. Device/OS/SSH-key validation still runs in full.
  async requestProvisionAsOperator(
    input: ProvisionRequest,
    audit?: LifecycleJobAudit,
    options?: LifecycleRequestOptions,
  ): Promise<LifecycleJobRecord> {
    this.rejectNonReservedRollingProvision(input);
    await this.assertProvisionDeploymentNameAvailable(input.organizationId, input.deploymentName);
    const ctx = await this.provisionOperation.assembleContextForReplay(input);
    return this.runProvision(input, ctx, audit, options);
  }

  private rejectNonReservedRollingProvision(input: {
    contractType?: string | null;
    isInterruptible?: boolean | null;
  }): void {
    const rejection = provisionContractTypeWriteRejection({
      contractType: input.contractType,
      isInterruptible: input.isInterruptible,
    });
    if (rejection) {
      throw new BadRequestException(rejection);
    }
  }

  private async assertProvisionDeploymentNameAvailable(organizationId: string, deploymentName: string): Promise<void> {
    await DeploymentRecord.assertNicknameAvailable(organizationId, deploymentName);
  }

  private async runProvision(
    input: ProvisionRequest,
    ctx: ProvisionContext,
    audit?: LifecycleJobAudit,
    options?: LifecycleRequestOptions,
  ): Promise<LifecycleJobRecord> {
    const internalProvision = input.internalProvision ?? false;
    const { fromInvite, manualBilling } = await this.resolveProvisionInviteFlags({
      deviceId: input.deviceId,
      userId: input.userId,
      organizationId: input.organizationId,
      internalProvision,
    });
    const knownAccount = await this.resolveKnownAccount({
      organizationId: input.organizationId,
      internalProvision,
    });
    const job = await this.run({
      jobType: JobType.Provision,
      deviceId: input.deviceId,
      organizationId: input.organizationId,
      performedBy: audit?.retriedBy ?? input.userId,
      source: input.source,
      triggeredByEmail: audit?.triggeredByEmail,
      payload: {
        operatingSystemSlug: input.operatingSystemSlug,
        request: this.serializeRequest(input),
        internalProvision,
        manualBilling,
        ...this.auditPayload(audit),
      },
      prepare: async () => {
        const reservationId = await this.provisionOperation.createReservation(input);
        try {
          const deploymentId = await this.provisionOperation.createDeployment(input, ctx.baseLayerId, reservationId);
          await this.provisionOperation.acceptInvite(reservationId);
          return { deploymentId, reservationId };
        } catch (error) {
          await this.endReservationQuietly(reservationId);
          throw error;
        }
      },
      gate: (jobId, override) =>
        this.gateBus.runGate(
          'provision.authorize',
          this.provisionAuthorizePayload({
            jobId,
            deviceId: input.deviceId,
            organizationId: input.organizationId,
            customerUserId: input.userId,
            internalProvision,
            manualBilling,
            fromInvite,
            knownAccount,
            supplierOrganizationId: ctx.supplierOrganizationId,
          }),
          { override },
        ),
      hold: async (_jobId, prep) => {
        const deploymentId = this.requireDeploymentId(prep.deploymentId, 'provision hold');
        return (await this.clusterNetwork.attach(deploymentId, input.deviceId)).pendingReason;
      },
      dispatch: async (jobId, prep) => {
        const deploymentId = this.requireDeploymentId(prep.deploymentId, 'provision dispatch');
        await this.provisionOperation.publish(input, deploymentId, ctx.pubkeys, jobId);
      },
      bypassMaintenanceGate: options?.bypassMaintenanceGate,
    });
    if (job.data.phase === LifecycleJobPhase.DISPATCHED && job.data.deploymentId) {
      await this.emitProvisionStarted({
        jobId: job.data.id,
        deviceId: input.deviceId,
        deploymentId: job.data.deploymentId,
        organizationId: input.organizationId,
        internalProvision,
        manualBilling,
      });
    }
    return job;
  }

  async requestReprovision(
    input: ReprovisionRequest,
    audit?: LifecycleJobAudit,
    options?: LifecycleRequestOptions,
  ): Promise<LifecycleJobRecord> {
    const ctx = await this.reprovisionOperation.assembleContext(input);
    return this.run({
      jobType: JobType.Reprovision,
      deviceId: input.deviceId,
      deploymentId: ctx.deploymentId,
      organizationId: ctx.organizationId,
      performedBy: audit?.retriedBy ?? input.userId,
      source: input.source,
      triggeredByEmail: audit?.triggeredByEmail,
      payload: {
        operatingSystemSlug: input.operatingSystemSlug,
        tee: input.tee ?? false,
        customizations: input.customizations ?? null,
        request: this.serializeRequest(input),
        ...this.auditPayload(audit),
      },
      dispatch: (jobId) =>
        this.reprovisionOperation.dispatch({
          input,
          organizationId: ctx.organizationId,
          baseLayerId: ctx.baseLayerId,
          pubkeys: ctx.pubkeys,
          jobId,
        }),
      bypassMaintenanceGate: options?.bypassMaintenanceGate,
    });
  }

  async requestDeprovision(input: DeprovisionRequest): Promise<LifecycleJobRecord> {
    const deploymentId = await this.resolveDeploymentToEnd(input);

    return this.run({
      jobType: JobType.Deprovision,
      deviceId: input.deviceId,
      deploymentId,
      organizationId: input.organizationId,
      performedBy: input.userId,
      source: input.source,
      triggeredByEmail: input.triggeredByEmail,
      payload: {},
      expectedDeploymentId: input.expectedDeploymentId,
      gateOverride: input.gateOverride,
      gate: (jobId, override) =>
        this.runDeprovisionGate(
          jobId,
          input.deviceId,
          deploymentId,
          input.organizationId,
          override,
          override ? input.userId : undefined,
        ),
      dispatch: async (jobId) => {
        await this.clusterNetwork.detach(deploymentId, input.deviceId, { propagateClientErrors: true });
        await this.deprovisionOperation.dispatch({
          deviceId: input.deviceId,
          organizationId: input.organizationId,
          deploymentId,
          jobId,
        });
      },
    });
  }

  // An expected rental is only checked under the claim: a lookup here could answer 404 for a rental that was replaced.
  private async resolveDeploymentToEnd(input: DeprovisionRequest): Promise<string> {
    if (input.expectedDeploymentId === undefined) {
      const context = await this.deprovisionOperation.assembleContext(input.deviceId, input.organizationId);
      return context.deploymentId;
    }
    await this.deprovisionOperation.assertDispatchable(input.deviceId);
    return input.expectedDeploymentId;
  }

  /** Get a stuck device unstuck: wipes a device with NO active deployment; rejects if one exists.
   * Skips the billing-shaped deprovision.authorize gate — there's no deployment/org to authorize. */
  async requestDeprovisionWithoutDeployment(input: DeprovisionWithoutDeploymentRequest): Promise<LifecycleJobRecord> {
    if (input.expectedDeploymentId === undefined) {
      const existing = await DeploymentRecord.findAggregateUnscoped({
        where: { endDate: null, server: { deviceId: input.deviceId } },
      });
      if (existing) {
        throw new BadRequestException('Device has an active deployment — end the rental instead of deprovisioning it');
      }
    }
    await this.deprovisionOperation.assertDispatchable(input.deviceId);

    return this.run({
      jobType: JobType.Deprovision,
      deviceId: input.deviceId,
      organizationId: null,
      performedBy: input.userId,
      source: input.source,
      triggeredByEmail: input.triggeredByEmail,
      payload: {},
      expectedDeploymentId: input.expectedDeploymentId,
      dispatch: (jobId) => this.deprovisionOperation.dispatchWithoutDeployment({ deviceId: input.deviceId, jobId }),
    });
  }

  async requestInterruptibleDeprovision(input: InterruptibleDeprovisionRequest): Promise<LifecycleJobRecord> {
    const { deploymentId } = await this.deprovisionOperation.assembleContext(input.deviceId, input.organizationId);

    const job: LifecycleJobRecord = LifecycleJobRecord.build({
      jobType: JobType.Deprovision,
      phase: LifecycleJobPhase.REQUESTED,
      deviceId: input.deviceId,
      deploymentId,
      organizationId: input.organizationId,
      performedBy: input.userId,
      source: input.source,
      payload: this.withAttribution(
        {
          interruptible: true,
          interruptionWarningTime: input.interruptionWarningTime,
          ...(input.gateOverride ? { gateOverride: true } : {}),
        },
        input.userId,
        input.source,
        input.triggeredByEmail,
      ),
    });
    await job.save();

    await this.scheduleInterruptibleDeprovision(job, deploymentId, input.organizationId, input.interruptionWarningTime);

    return job;
  }

  private async scheduleInterruptibleDeprovision(
    job: LifecycleJobRecord,
    deploymentId: string,
    organizationId: string,
    noticeMs: number,
    options?: { linkedJobId?: string },
  ): Promise<void> {
    const interruptAt = new Date(Date.now() + noticeMs);

    await this.markScheduledInterruption(deploymentId, organizationId, noticeMs);

    job.schedule(interruptAt);
    if (options?.linkedJobId) job.set({ linkedJobId: options.linkedJobId });
    await job.save();

    this.eventBus.emit('deployment.interruption.scheduled', {
      deploymentId,
      organizationId,
      interruptAt,
    });

    await this.scheduledQueue.add(
      RESUME_SCHEDULED_JOB,
      { jobId: job.data.id },
      {
        delay: noticeMs,
        jobId: job.data.id,
        attempts: SCHEDULED_RESUME_ATTEMPTS,
        backoff: { type: 'exponential', delay: SCHEDULED_RESUME_BACKOFF_MS },
      },
    );
  }

  async resumeScheduled(jobId: string): Promise<void> {
    const job: LifecycleJobRecord | null = await LifecycleJobRecord.findByIdUnscoped(jobId);
    if (!job) {
      this.logger.warn(`resumeScheduled: no LifecycleJob ${jobId}`);
      return;
    }
    if (job.data.phase !== LifecycleJobPhase.SCHEDULED) {
      this.logger.warn(`resumeScheduled: job ${jobId} is ${job.data.phase}, not SCHEDULED — skipping`);
      return;
    }

    const { deviceId, deploymentId, organizationId, performedBy } = job.data;
    if (!deviceId || !deploymentId || !organizationId || !performedBy) {
      throw new Error(`Scheduled job ${jobId} is missing device/deployment/organization/actor`);
    }

    // Phase writes are CAS claims: inbound results may drive the job forward concurrently — losing a claim means cede, never overwrite.
    if (
      !(await LifecycleJobRecord.claimTransition(jobId, LifecycleJobPhase.SCHEDULED, LifecycleJobPhase.AUTHORIZING))
    ) {
      this.logger.warn(`resumeScheduled: job ${jobId} left SCHEDULED concurrently — skipping`);
      return;
    }
    job.authorize();
    const deprovisionPayload = z.object({ gateOverride: z.literal(true).optional() }).safeParse(job.data.payload);
    const gateOverride = deprovisionPayload.success && deprovisionPayload.data.gateOverride === true;
    try {
      if (job.data.linkedJobId) await this.assertEvictionNotUnderMaintenance(deviceId);
      await this.runDeprovisionGate(
        jobId,
        deviceId,
        deploymentId,
        organizationId,
        gateOverride,
        gateOverride ? performedBy : undefined,
      );
    } catch (error) {
      await this.handleResumeFailure(job, deploymentId, organizationId, error);
      return;
    }

    if (
      !(await LifecycleJobRecord.claimTransition(jobId, LifecycleJobPhase.AUTHORIZING, LifecycleJobPhase.DISPATCHED))
    ) {
      this.logger.warn(`resumeScheduled: job ${jobId} resolved by inbound results mid-resume — skipping dispatch`);
      return;
    }
    job.dispatch();
    try {
      await this.clusterNetwork.detach(deploymentId, deviceId);
      await this.deprovisionOperation.dispatch({ deviceId, organizationId, deploymentId, jobId });
    } catch (error) {
      await this.handleResumeFailure(job, deploymentId, organizationId, error);
      return;
    }

    this.eventBus.emit('lifecycle.dispatched', {
      jobId: job.data.id,
      jobType: job.data.jobType,
      deviceId,
      deploymentId,
      organizationId,
      source: job.data.source,
      performedBy,
    });
  }

  async requestInterruptibleProvision(
    input: InterruptibleProvisionInput,
  ): Promise<InterruptibleProvisionRequestResult> {
    this.rejectNonReservedRollingProvision({ isInterruptible: true });
    const request = ProvisionRequestSchema.parse(input.request);
    await this.assertProvisionDeploymentNameAvailable(request.organizationId, request.deploymentName);

    const outgoing = await DeploymentRecord.findAggregateUnscoped({
      where: { endDate: null, server: { deviceId: input.deviceId } },
    });
    if (!outgoing) {
      throw new NotFoundException('No active deployment to interrupt on this device');
    }

    if (!interruptibleEvictionRequiresApproval()) {
      const result = await this.executeInterruptibleProvision({
        deviceId: input.deviceId,
        request,
        expectedDeploymentId: outgoing.id,
      });
      return { status: 'executing', ...result };
    }

    const created = await ActiveRecordRegistry.client.adminLifecycleRequest.create({
      data: {
        type: AdminLifecycleRequestType.DEPROVISION,
        status: AdminLifecycleRequestStatus.PENDING,
        deploymentId: outgoing.id,
        deviceId: input.deviceId,
        requestedById: request.userId,
        requestBody: this.serializeRequest(request),
      },
      select: { id: true },
    });
    return { status: 'pending_approval', requestId: created.id };
  }

  async executeInterruptibleProvision(input: InterruptibleProvisionInput): Promise<InterruptibleProvisionResult> {
    this.rejectNonReservedRollingProvision({ isInterruptible: true });
    await this.assertProvisionDeploymentNameAvailable(input.request.organizationId, input.request.deploymentName);
    const outgoing = await DeploymentRecord.findAggregateUnscoped({
      where: { endDate: null, server: { deviceId: input.deviceId } },
    });
    if (!outgoing) {
      throw new NotFoundException('No active deployment to interrupt on this device');
    }
    if (input.expectedDeploymentId && outgoing.id !== input.expectedDeploymentId) {
      throw new ConflictException(
        'The deployment captured for this eviction is no longer the active deployment on the device',
      );
    }
    if (!outgoing.isInterruptible) {
      throw new ConflictException('The active deployment on this device is not interruptible and cannot be evicted');
    }
    const outgoingDeploymentId = outgoing.id;
    const outgoingOrgId = outgoing.customerId;
    const noticeMs = outgoing.interruptibleNoticePeriod ?? DEFAULT_INTERRUPTIBLE_NOTICE_MS;

    const claimId = await this.createInterruptibleClaim(input, noticeMs);

    const incomingPayload: IncomingProvisionPayload = {
      interruptible: true,
      interruptibleClaimId: claimId,
      request: input.request,
    };
    const incomingJob: LifecycleJobRecord = LifecycleJobRecord.build({
      jobType: JobType.Provision,
      phase: LifecycleJobPhase.REQUESTED,
      deviceId: input.request.deviceId,
      organizationId: input.request.organizationId,
      performedBy: input.request.userId,
      source: input.request.source,
      payload: this.withAttribution(this.toJson(incomingPayload), input.request.userId, input.request.source),
    });
    await incomingJob.save();
    const incomingJobId = incomingJob.data.id;

    const deprovisionJob: LifecycleJobRecord = LifecycleJobRecord.build({
      jobType: JobType.Deprovision,
      phase: LifecycleJobPhase.REQUESTED,
      deviceId: input.deviceId,
      deploymentId: outgoingDeploymentId,
      organizationId: outgoingOrgId,
      performedBy: input.request.userId,
      source: input.request.source,
      payload: this.withAttribution(
        { interruptible: true, interruptionWarningTime: noticeMs },
        input.request.userId,
        input.request.source,
      ),
    });
    await deprovisionJob.save();

    await this.scheduleInterruptibleDeprovision(deprovisionJob, outgoingDeploymentId, outgoingOrgId, noticeMs, {
      linkedJobId: incomingJobId,
    });

    this.eventBus.emit('deployment.interruption.queued', {
      incomingOrgId: input.request.organizationId,
      deviceId: input.deviceId,
      deploymentName: input.request.deploymentName,
      delayMs: noticeMs,
      incomingJobId,
    });

    return { deprovisionJobId: deprovisionJob.data.id, incomingJobId, claimId };
  }

  async enqueueLinkedProvision(linkedJobId: string): Promise<void> {
    await this.scheduledQueue.add(
      START_LINKED_PROVISION_JOB,
      { jobId: linkedJobId },
      {
        jobId: `${START_LINKED_PROVISION_JOB}-${linkedJobId}`,
        attempts: SCHEDULED_RESUME_ATTEMPTS,
        backoff: { type: 'exponential', delay: SCHEDULED_RESUME_BACKOFF_MS },
      },
    );
  }

  async startLinkedProvision(linkedJobId: string, { finalAttempt = false } = {}): Promise<void> {
    const job: LifecycleJobRecord | null = await LifecycleJobRecord.findByIdUnscoped(linkedJobId);
    if (!job) {
      this.logger.warn(`startLinkedProvision: no LifecycleJob ${linkedJobId}`);
      return;
    }
    if (job.data.phase !== LifecycleJobPhase.REQUESTED) {
      this.logger.warn(`startLinkedProvision: job ${linkedJobId} is ${job.data.phase}, not REQUESTED — skipping`);
      return;
    }

    const payload = this.parseIncomingProvisionPayload(job.data.payload);
    const request = payload.request;
    const internalProvision = request.internalProvision ?? false;
    const { fromInvite, manualBilling } = await this.resolveProvisionInviteFlags({
      deviceId: request.deviceId,
      userId: request.userId,
      organizationId: request.organizationId,
      internalProvision,
    });
    const knownAccount = await this.resolveKnownAccount({
      organizationId: request.organizationId,
      internalProvision,
    });

    // The job stays REQUESTED until its rental can be created, so a retry of this queue job still finds it. Each
    // attempt restarts the stuck-sweep window, so slow gates and the queue backoff cannot use it up.
    const { count } = await ActiveRecordRegistry.client.lifecycleJob.updateMany({
      where: { id: linkedJobId, phase: LifecycleJobPhase.REQUESTED },
      data: { updatedAt: new Date() },
    });
    if (count === 0) {
      this.logger.warn(`startLinkedProvision: job ${linkedJobId} left REQUESTED concurrently — skipping`);
      return;
    }

    let supplierOrganizationId: string | null;
    let deferredReason: string | undefined;
    let deferredBy: string | null = null;
    try {
      ({ supplierOrganizationId } = await this.provisionOperation.assembleContextForReplay(request));
    } catch (error) {
      await this.failLinkedProvision(job, payload.interruptibleClaimId, error);
      return;
    }

    // Gates can outlast the device claim, so they run before it and the server is checked again under it.
    try {
      await this.gateBus.runGate(
        'provision.authorize',
        this.provisionAuthorizePayload({
          jobId: linkedJobId,
          deviceId: request.deviceId,
          organizationId: request.organizationId,
          customerUserId: request.userId,
          internalProvision,
          manualBilling,
          fromInvite,
          knownAccount,
          supplierOrganizationId,
        }),
      );
    } catch (error) {
      if (error instanceof LifecycleGateDeferral) {
        deferredReason = error.reason;
        deferredBy = deferringPlugin(error);
      } else {
        await this.failLinkedProvision(job, payload.interruptibleClaimId, error);
        return;
      }
    }

    const rental = await this.createLinkedRental(job, payload, finalAttempt);
    if (!rental) return;
    const { ctx, reservationId, deploymentId } = rental;

    let deferralCause: DeferralCause = 'gate';
    if (deferredReason === undefined) {
      try {
        const { pendingReason } = await this.clusterNetwork.attach(deploymentId, request.deviceId);
        if (pendingReason !== null) {
          deferredReason = pendingReason;
          deferralCause = 'fabric';
        }
      } catch (error) {
        await this.failLinkedProvision(job, payload.interruptibleClaimId, error, reservationId);
        return;
      }
    }

    if (deferredReason !== undefined) {
      if (await LifecycleJobRecord.claimDeferral(linkedJobId, LifecycleJobPhase.AUTHORIZING, deferredBy)) {
        job.defer(deferredBy);
        this.eventBus.emit('lifecycle.deferred', {
          jobId: linkedJobId,
          jobType: JobType.Provision,
          deviceId: request.deviceId,
          deploymentId,
          organizationId: request.organizationId,
          source: request.source,
          performedBy: request.userId,
          reason: deferredReason,
          cause: deferralCause,
          deferredBy,
        });
      } else {
        this.logger.warn(`startLinkedProvision: job ${linkedJobId} left AUTHORIZING concurrently — skipping defer`);
        if (deferralCause === 'fabric') await this.clusterNetwork.detach(deploymentId, request.deviceId);
      }
      return;
    }

    if (
      !(await LifecycleJobRecord.claimTransition(
        linkedJobId,
        LifecycleJobPhase.AUTHORIZING,
        LifecycleJobPhase.DISPATCHED,
      ))
    ) {
      this.logger.warn(`startLinkedProvision: job ${linkedJobId} resolved concurrently — skipping dispatch`);
      return;
    }
    job.dispatch();
    try {
      await this.provisionOperation.publish(request, deploymentId, ctx.pubkeys, linkedJobId);
    } catch (error) {
      await this.clusterNetwork.detach(deploymentId, request.deviceId);
      await this.failLinkedProvision(job, payload.interruptibleClaimId, error, reservationId);
      return;
    }

    await this.completeInterruptibleClaim(payload.interruptibleClaimId);

    await this.emitProvisionStarted({
      jobId: linkedJobId,
      deviceId: request.deviceId,
      deploymentId,
      organizationId: request.organizationId,
      internalProvision,
      manualBilling,
    });

    this.eventBus.emit('lifecycle.dispatched', {
      jobId: linkedJobId,
      jobType: JobType.Provision,
      deviceId: request.deviceId,
      deploymentId,
      organizationId: request.organizationId,
      source: request.source,
      performedBy: request.userId,
    });
  }

  private async createLinkedRental(
    job: LifecycleJobRecord,
    { request, interruptibleClaimId }: IncomingProvisionPayload,
    finalAttempt: boolean,
  ): Promise<{ ctx: ProvisionContext; reservationId: string; deploymentId: string } | null> {
    const jobId = job.data.id;
    const claim = await this.deviceClaim.acquireWithin(request.deviceId, LINKED_PROVISION_CLAIM_WAIT_MS);
    if (!claim) {
      await this.yieldLinkedProvision(jobId, 'another lifecycle request holds the server', finalAttempt);
      return null;
    }
    let reservationId: string | undefined;
    try {
      let ctx: ProvisionContext;
      try {
        ctx = await this.provisionOperation.assembleContextForReplay(request);
      } catch (error) {
        await this.failLinkedProvision(job, interruptibleClaimId, error);
        return null;
      }
      if (await hasDeprovisionInFlight(request.deviceId)) {
        await this.yieldLinkedProvision(jobId, 'the server is being deprovisioned', finalAttempt);
        return null;
      }
      if (
        !(await LifecycleJobRecord.claimTransition(jobId, LifecycleJobPhase.REQUESTED, LifecycleJobPhase.AUTHORIZING))
      ) {
        this.logger.warn(`startLinkedProvision: job ${jobId} left REQUESTED concurrently — skipping`);
        return null;
      }
      job.authorize();
      try {
        reservationId = await this.provisionOperation.createReservation(request);
        const deploymentId = await this.provisionOperation.createDeployment(request, ctx.baseLayerId, reservationId);
        job.attachDeployment(deploymentId);
        await job.save();
        return { ctx, reservationId, deploymentId };
      } catch (error) {
        await this.failLinkedProvision(job, interruptibleClaimId, error, reservationId);
        return null;
      }
    } finally {
      await this.deviceClaim.release(request.deviceId, claim);
    }
  }

  private async yieldLinkedProvision(jobId: string, reason: string, finalAttempt: boolean): Promise<void> {
    if (!finalAttempt) throw new ConflictException(`Linked provision ${jobId} has to wait: ${reason}`);
    await this.abortLinkedProvision(jobId, `server not available for the takeover: ${reason}`);
  }

  async abortLinkedProvision(linkedJobId: string, reason: string): Promise<void> {
    const job: LifecycleJobRecord | null = await LifecycleJobRecord.findByIdUnscoped(linkedJobId);
    if (!job) return;

    const claimId = this.tryReadClaimId(job.data.payload);
    const from = job.data.phase;
    if (
      from !== LifecycleJobPhase.REQUESTED &&
      from !== LifecycleJobPhase.AUTHORIZING &&
      from !== LifecycleJobPhase.DEFERRED
    ) {
      this.logger.warn(`abortLinkedProvision: job ${linkedJobId} is ${from} — not a parked provision, skipping`);
      return;
    }
    const claimed = await LifecycleJobRecord.claimTransition(linkedJobId, from, LifecycleJobPhase.ABORTED, reason);
    if (!claimed) {
      this.logger.warn(`abortLinkedProvision: job ${linkedJobId} resolved concurrently — skipping abort`);
      return;
    }
    job.abort(reason);
    this.emitRequestFailure(job);
    if (job.data.deploymentId) await this.endReservationForDeployment(job.data.deploymentId);
    if (claimId) await this.releaseInterruptibleClaim(claimId);
    this.logger.warn(`abortLinkedProvision: job ${linkedJobId} aborted: ${reason}`);
  }

  async resumeDeferred(jobId: string): Promise<boolean> {
    const job: LifecycleJobRecord | null = await LifecycleJobRecord.findByIdUnscoped(jobId);
    if (!job) {
      this.logger.warn(`resumeDeferred: no LifecycleJob ${jobId}`);
      return false;
    }
    if (job.data.phase !== LifecycleJobPhase.DEFERRED) {
      this.logger.warn(`resumeDeferred: job ${jobId} is ${job.data.phase}, not DEFERRED — skipping`);
      return false;
    }
    if (job.data.jobType !== JobType.Provision) {
      throw new BadRequestException(`resumeDeferred supports only Provision jobs; job ${jobId} is ${job.data.jobType}`);
    }

    const { deviceId, deploymentId, organizationId, performedBy } = job.data;
    if (!deviceId || !deploymentId || !organizationId || !performedBy) {
      throw new Error(`Deferred provision ${jobId} is missing device/deployment/organization/actor`);
    }

    const request = this.parseDeferredProvisionRequest(job.data.payload);
    const claimId = this.tryReadClaimId(job.data.payload);
    const internalProvision = request.internalProvision ?? false;
    const storedBilling = z.object({ manualBilling: z.boolean() }).safeParse(job.data.payload);
    const manualBilling = storedBilling.success
      ? storedBilling.data.manualBilling
      : await this.resolveManualBilling({
          deviceId: request.deviceId,
          userId: request.userId,
          organizationId: request.organizationId,
          internalProvision,
        });
    const ctx = await this.provisionOperation.assembleContextForResume(request);

    if (!(await LifecycleJobRecord.claimTransition(jobId, LifecycleJobPhase.DEFERRED, LifecycleJobPhase.AUTHORIZING))) {
      this.logger.warn(`resumeDeferred: job ${jobId} left DEFERRED concurrently — skipping`);
      return false;
    }
    job.authorize();

    let pendingReason: string | null;
    try {
      ({ pendingReason } = await this.clusterNetwork.attach(deploymentId, request.deviceId));
    } catch (error) {
      const message = getErrorMessage(error);
      if (
        await LifecycleJobRecord.claimTransition(
          jobId,
          LifecycleJobPhase.AUTHORIZING,
          LifecycleJobPhase.ABORTED,
          message,
        )
      ) {
        job.abort(message);
        this.emitRequestFailure(job);
        await this.endReservationForDeployment(deploymentId);
        if (claimId) await this.releaseInterruptibleClaim(claimId);
      } else {
        this.logger.warn(`resumeDeferred: job ${jobId} resolved concurrently — dropping attach failure: ${message}`);
      }
      throw error;
    }
    if (pendingReason !== null) {
      if (!(await LifecycleJobRecord.claimDeferral(jobId, LifecycleJobPhase.AUTHORIZING, null))) {
        this.logger.warn(
          `resumeDeferred: job ${jobId} resolved concurrently — releasing the fabric instead of holding`,
        );
        await this.clusterNetwork.detach(deploymentId, request.deviceId);
        return false;
      }
      job.defer(null);
      this.eventBus.emit('lifecycle.deferred', {
        jobId,
        jobType: JobType.Provision,
        deviceId,
        deploymentId,
        organizationId,
        source: job.data.source,
        performedBy,
        reason: pendingReason,
        cause: 'fabric',
        deferredBy: null,
      });
      return false;
    }

    // A crash between the two claims strands the job in AUTHORIZING; the stuck-sweep reaps it — no in-process rollback needed.
    if (
      !(await LifecycleJobRecord.claimTransition(jobId, LifecycleJobPhase.AUTHORIZING, LifecycleJobPhase.DISPATCHED))
    ) {
      this.logger.warn(`resumeDeferred: job ${jobId} resolved concurrently — skipping dispatch`);
      return false;
    }
    job.dispatch();
    try {
      await this.provisionOperation.publish(request, deploymentId, ctx.pubkeys, jobId);
    } catch (error) {
      await this.clusterNetwork.detach(deploymentId, request.deviceId);
      job.fail(getErrorMessage(error));
      await job.save();
      this.emitRequestFailure(job);
      await this.endReservationForDeployment(deploymentId);
      if (claimId) await this.releaseInterruptibleClaim(claimId);
      throw error;
    }

    if (claimId) await this.completeInterruptibleClaim(claimId);
    await this.emitProvisionStarted({
      jobId,
      deviceId,
      deploymentId,
      organizationId,
      internalProvision,
      manualBilling,
    });

    this.eventBus.emit('lifecycle.dispatched', {
      jobId,
      jobType: JobType.Provision,
      deviceId,
      deploymentId,
      organizationId,
      source: job.data.source,
      performedBy,
    });
    return true;
  }

  async abortDeferred(jobId: string, reason: string, options?: AbortDeferredOptions): Promise<boolean> {
    const job: LifecycleJobRecord | null = await LifecycleJobRecord.findByIdUnscoped(jobId);
    if (!job) {
      this.logger.warn(`abortDeferred: no LifecycleJob ${jobId}`);
      return false;
    }
    if (job.data.phase !== LifecycleJobPhase.DEFERRED) {
      this.logger.warn(`abortDeferred: job ${jobId} is ${job.data.phase}, not DEFERRED — skipping`);
      return false;
    }

    // End the parked deployment before claiming ABORTED so a failed save stays retryable.
    if (job.data.deploymentId) await this.endActiveDeploymentForAbort(job);

    if (
      !(await LifecycleJobRecord.claimTransition(jobId, LifecycleJobPhase.DEFERRED, LifecycleJobPhase.ABORTED, reason))
    ) {
      this.logger.warn(`abortDeferred: job ${jobId} resolved concurrently — skipping abort`);
      return false;
    }
    job.abort(reason);
    this.emitRequestFailure(job, options?.customerNotified);
    // A host hold (deferredBy null) attached the network; a gate deferral parked before any attach.
    if (!job.data.deferredBy && job.data.deploymentId && job.data.deviceId) {
      await this.clusterNetwork.detach(job.data.deploymentId, job.data.deviceId);
    }
    if (job.data.deploymentId) await this.endReservationForDeployment(job.data.deploymentId);
    const claimId = this.tryReadClaimId(job.data.payload);
    if (claimId) await this.releaseInterruptibleClaim(claimId);
    this.logger.warn(`abortDeferred: job ${jobId} aborted: ${reason}`);
    return true;
  }

  private async endReservationQuietly(reservationId: string): Promise<void> {
    try {
      await this.reservationsService.endReservation(reservationId);
    } catch (error) {
      this.logger.error(`Failed to compensate reservation ${reservationId}: ${getErrorMessage(error)}`);
    }
  }

  private async endProvisionRentalQuietly(jobId: string, deviceId: string, deploymentId: string): Promise<boolean> {
    try {
      const deployment: DeploymentRecord | null = await DeploymentRecord.findOneUnscoped({
        where: { id: deploymentId, endDate: null },
      });
      if (!deployment) return false;
      await endOpenRentalWithRevocation(this.deviceTokensService, deployment, {
        deviceId,
        note: `Deployment ended by failed provision job ${jobId}`,
        notifications: this.notifications,
        warn: (message) => this.logger.warn(message),
      });
    } catch (error) {
      this.logger.error(
        `Failed to end deployment ${deploymentId} for failed provision ${jobId}: ${getErrorMessage(error)}`,
      );
      return false;
    }
    try {
      const result = await this.deviceRecordPublisher.writeForDevice(deviceId, { requestId: jobId });
      DeviceRecordPublisher.warnIfPublishSkipped(this.logger, result, 'provisionFailure', deviceId, jobId);
    } catch (error) {
      this.logger.warn(
        `Failed to republish device_record for provisionFailure of ${deviceId}: ${getErrorMessage(error)}`,
        jobId,
      );
    }
    return true;
  }

  private async endActiveDeploymentForAbort(job: LifecycleJobRecord): Promise<void> {
    const deploymentId = job.data.deploymentId;
    if (!deploymentId) return;
    const deployment: DeploymentRecord | null = await DeploymentRecord.findOneUnscoped({ where: { id: deploymentId } });
    if (!deployment || deployment.data.endDate) return;
    // Locked rows still end. The reservation stays until the abort claim sticks, so a lost race does not close it.
    await endOpenRentalWithRevocation(this.deviceTokensService, deployment, {
      deviceId: job.data.deviceId,
      note: `Deployment ended by aborted job ${job.data.id}`,
      notifications: this.notifications,
      warn: (message) => this.logger.warn(message),
      endReservation: false,
    });
  }

  private async endReservationForDeployment(deploymentId: string): Promise<void> {
    const deployment: DeploymentRecord | null = await DeploymentRecord.findOneUnscoped({ where: { id: deploymentId } });
    const reservationId = deployment?.data.reservationId ?? null;
    if (reservationId) await this.endReservationQuietly(reservationId);
  }

  private parseDeferredProvisionRequest(payload: unknown): ProvisionRequest {
    const parsed = z.object({ request: ProvisionRequestSchema }).safeParse(payload);
    if (!parsed.success) {
      throw new Error(`Deferred provision payload missing a valid request: ${parsed.error.message}`);
    }
    return parsed.data.request;
  }

  private async failLinkedProvision(
    job: LifecycleJobRecord,
    claimId: string,
    error: unknown,
    reservationId?: string,
  ): Promise<void> {
    if (reservationId) await this.endReservationQuietly(reservationId);
    if (this.isPermanentResumeFailure(error)) {
      const to = job.data.phase === LifecycleJobPhase.DISPATCHED ? LifecycleJobPhase.FAILED : LifecycleJobPhase.ABORTED;
      const claimed = await LifecycleJobRecord.claimTransition(job.data.id, job.data.phase, to, getErrorMessage(error));
      if (!claimed) {
        this.logger.warn(
          `startLinkedProvision: job ${job.data.id} resolved concurrently — dropping permanent failure: ${getErrorMessage(error)}`,
        );
        return;
      }
      if (to === LifecycleJobPhase.FAILED) job.fail(getErrorMessage(error));
      else job.abort(getErrorMessage(error));
      this.emitRequestFailure(job);
      await this.releaseInterruptibleClaim(claimId);
      this.logger.warn(`startLinkedProvision: job ${job.data.id} terminated (permanent): ${getErrorMessage(error)}`);
      return;
    }
    throw error;
  }

  private async createInterruptibleClaim(input: InterruptibleProvisionInput, noticeMs: number): Promise<string> {
    try {
      const claim = await ActiveRecordRegistry.client.interruptibleClaim.create({
        data: {
          deploymentName: input.request.deploymentName,
          status: InterruptibleClaimStatus.Pending,
          interruptAt: new Date(Date.now() + noticeMs),
          server: { connect: { deviceId: input.deviceId } },
          organization: { connect: { id: input.request.organizationId } },
          user: { connect: { id: input.request.userId } },
        },
        select: { id: true },
      });
      return claim.id;
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new ConflictException('host already has a pending interruptible claim');
      }
      throw error;
    }
  }

  private async completeInterruptibleClaim(claimId: string): Promise<void> {
    await ActiveRecordRegistry.client.interruptibleClaim.update({
      where: { id: claimId },
      data: { status: InterruptibleClaimStatus.Complete },
    });
  }

  // The partial unique index only guards Pending rows — release must delete, not flip status.
  private async releaseInterruptibleClaim(claimId: string): Promise<void> {
    try {
      await ActiveRecordRegistry.client.interruptibleClaim.delete({ where: { id: claimId } });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') return;
      throw error;
    }
  }

  // For a job that ended outside this service. A completed claim is the record of a takeover that started, so it stays.
  async releaseTakeoverClaim(jobPayload: unknown): Promise<void> {
    const claimId = this.tryReadClaimId(jobPayload);
    if (!claimId) return;
    await ActiveRecordRegistry.client.interruptibleClaim.deleteMany({
      where: { id: claimId, status: InterruptibleClaimStatus.Pending },
    });
  }

  private parseIncomingProvisionPayload(payload: unknown): IncomingProvisionPayload {
    return IncomingProvisionPayloadSchema.parse(payload);
  }

  private tryReadClaimId(payload: unknown): string | null {
    const parsed = z.object({ interruptibleClaimId: z.string() }).safeParse(payload);
    return parsed.success ? parsed.data.interruptibleClaimId : null;
  }

  private toJson(value: IncomingProvisionPayload): Prisma.JsonObject {
    return JSON.parse(JSON.stringify(value));
  }

  private serializeRequest(value: ProvisionRequest | ReprovisionRequest): Prisma.JsonObject {
    return JSON.parse(JSON.stringify(value));
  }

  // Retry-only fields; `triggeredByEmail` reaches the payload through `withAttribution`.
  private auditPayload(audit?: LifecycleJobAudit): Record<string, string> {
    if (!audit) return {};
    const extra: Record<string, string> = {};
    if (audit.retriedFromJobId) extra.retriedFromJobId = audit.retriedFromJobId;
    if (audit.retriedBy) extra.retriedBy = audit.retriedBy;
    if (audit.retryReason) extra.retryReason = audit.retryReason;
    return extra;
  }

  private withAttribution(
    payload: Prisma.JsonObject,
    performedBy: string,
    source: RequestSource,
    triggeredByEmail?: string,
  ): Prisma.InputJsonValue {
    const attribution: Record<string, string> = { triggeredBy: performedBy, source };
    if (triggeredByEmail) attribution.triggeredByEmail = triggeredByEmail;
    return { ...payload, ...attribution };
  }

  /** Transient failures rewind to SCHEDULED and rethrow for BullMQ retry (the grace timer fires only once); permanent failures terminalize and swallow. */
  private async handleResumeFailure(
    job: LifecycleJobRecord,
    deploymentId: string,
    organizationId: string,
    error: unknown,
  ): Promise<void> {
    if (this.isPermanentResumeFailure(error)) {
      const to = job.data.phase === LifecycleJobPhase.DISPATCHED ? LifecycleJobPhase.FAILED : LifecycleJobPhase.ABORTED;
      const claimed = await LifecycleJobRecord.claimTransition(job.data.id, job.data.phase, to, getErrorMessage(error));
      if (!claimed) {
        this.logger.warn(
          `resumeScheduled: job ${job.data.id} resolved concurrently — dropping permanent failure: ${getErrorMessage(error)}`,
        );
        return;
      }
      if (to === LifecycleJobPhase.FAILED) job.fail(getErrorMessage(error));
      else job.abort(getErrorMessage(error));
      emitLifecycleOutcome(this.eventBus, job, 'dispatch_failed');
      await DeploymentRecord.clearScheduledInterruption(deploymentId, organizationId);
      if (job.data.linkedJobId) {
        await this.abortLinkedProvision(
          job.data.linkedJobId,
          `outgoing deprovision ${job.data.id} ${to}: ${getErrorMessage(error)}`,
        );
      }
      this.logger.warn(`resumeScheduled: job ${job.data.id} terminated (permanent): ${getErrorMessage(error)}`);
      return;
    }
    const claimed = await LifecycleJobRecord.claimTransition(job.data.id, job.data.phase, LifecycleJobPhase.SCHEDULED);
    if (!claimed) {
      this.logger.warn(`resumeScheduled: job ${job.data.id} resolved concurrently — dropping transient retry`);
      return;
    }
    job.reschedule();
    throw error;
  }

  private async assertEvictionNotUnderMaintenance(deviceId: string): Promise<void> {
    const message = await this.maintenanceGate.activeWindowMessage(deviceId);
    if (message) throw new LifecycleGateRejection(message);
  }

  // GateUnavailableError is a fail-closed deny, not a retryable outage.
  private isPermanentResumeFailure(error: unknown): boolean {
    return (
      error instanceof LifecycleGateRejection ||
      error instanceof GateUnavailableError ||
      error instanceof BadRequestException ||
      error instanceof NotFoundException
    );
  }

  // Dispatch already succeeded; billed-line failure must not 500 the provision or skip the event.
  private async emitProvisionStarted(
    event: Omit<
      HydraOsEventMap['provision.started'],
      'billingFrequency' | 'reservationPrice' | 'deviceName' | 'deviceClass' | 'supplierOrganizationId'
    >,
  ): Promise<void> {
    let line: BilledProvisionLine;
    try {
      line = await this.provisionOperation.billedLineForDeployment(event.deploymentId);
    } catch (error) {
      this.logger.error(
        `billedLineForDeployment failed for ${event.deploymentId}: ${getErrorMessage(error)} — emitting provision.started with identity fallbacks`,
      );
      line = {
        billingFrequency: BillingFrequency.WEEKLY,
        reservationPrice: null,
        deviceName: event.deviceId,
        deviceClass: 'server',
        supplierOrganizationId: null,
      };
    }
    this.eventBus.emit('provision.started', {
      ...event,
      billingFrequency: line.billingFrequency,
      reservationPrice: line.reservationPrice,
      deviceName: line.deviceName || event.deviceId,
      deviceClass: line.deviceClass,
      supplierOrganizationId: line.supplierOrganizationId,
    });
  }

  private async resolveProvisionInviteFlags(input: {
    deviceId: string;
    userId: string;
    organizationId: string;
    internalProvision: boolean;
  }): Promise<{ fromInvite: boolean; manualBilling: boolean }> {
    if (input.internalProvision) return { fromInvite: false, manualBilling: false };
    return this.provisionOperation.resolveProvisionInviteFlags({
      deviceId: input.deviceId,
      userId: input.userId,
      organizationId: input.organizationId,
    });
  }

  private async resolveKnownAccount(input: { organizationId: string; internalProvision: boolean }): Promise<boolean> {
    if (input.internalProvision) return false;
    return this.provisionOperation.isKnownAccount(input.organizationId);
  }

  /** Resume path fallback when payload lacks stored manualBilling — one invite resolve. */
  private async resolveManualBilling(input: {
    deviceId: string;
    userId: string;
    organizationId: string;
    internalProvision: boolean;
  }): Promise<boolean> {
    const flags = await this.resolveProvisionInviteFlags(input);
    return flags.manualBilling;
  }

  private runDeprovisionGate(
    jobId: string,
    deviceId: string,
    deploymentId: string,
    organizationId: string,
    override = false,
    overrideBy?: string,
  ): Promise<void> {
    return this.gateBus.runGate(
      'deprovision.authorize',
      { jobId, deviceId, deploymentId, organizationId },
      { override, overrideBy },
    );
  }

  private async markScheduledInterruption(
    deploymentId: string,
    organizationId: string,
    warningMs: number,
  ): Promise<void> {
    const record: DeploymentRecord | null = await DeploymentRecord.findOneUnscoped({
      where: { id: deploymentId, customerId: organizationId, endDate: null },
    });
    if (record) {
      record.setScheduledInterruptionTime(warningMs);
      await record.save();
    }
  }

  /** A system job has no actor, deployment or gate — nothing to bill or defer; the row exists so inbound results correlate and the timeline is queryable. */
  async runSystem(params: RunSystemParams): Promise<LifecycleJobRecord> {
    const payload: SystemJobPayload = { source: params.source, zoneId: params.zoneId };
    const job: LifecycleJobRecord = LifecycleJobRecord.build({
      jobType: params.jobType,
      phase: LifecycleJobPhase.REQUESTED,
      deviceId: params.deviceId,
      deploymentId: null,
      organizationId: null,
      performedBy: null,
      source: RequestSource.SYSTEM,
      payload,
    });
    await job.save();
    try {
      await this.proceed(job, { dispatch: params.dispatch });
    } catch (error) {
      emitLifecycleOutcome(this.eventBus, job, 'dispatch_failed');
      throw error;
    }
    return job;
  }

  // The zone controller runs one device-lock saga at a time and fails a second after the lock-wait cap, so refuse before any write.
  private async assertNoZctrlSagaInFlight(deviceId: string): Promise<void> {
    const zoneId = await this.deviceContext.getDeviceZoneId(deviceId);
    if (!zoneId) return;
    const sagaName = await this.zctrlQueue.findLiveDeviceLockSaga(zoneId, deviceId);
    if (!sagaName) return;
    this.logger.warn(
      `Refusing lifecycle request for device ${deviceId}: ${sagaName} saga still live in zone ${zoneId}`,
    );
    throw new ConflictException(
      `A previous ${sagaName.replaceAll('_', ' ')} is still running on this server. Try again once it has finished.`,
    );
  }

  private async assertExpectedRental({ deviceId, organizationId, expectedDeploymentId }: RunParams): Promise<void> {
    const rental = await DeploymentRecord.findOneUnscoped({ where: { endDate: null, server: { deviceId } } });
    if ((rental?.data.id ?? null) !== expectedDeploymentId) {
      throw new ConflictException(
        'The rental of this server changed, so nothing was done. Check the server before you try again.',
      );
    }
    if (rental && rental.data.customerId !== organizationId) {
      throw new NotFoundException('No active deployment to deprovision for this device');
    }
  }

  // Atomic per-device claim: two requests that arrive together cannot both create a job and enqueue a saga.
  private async run(params: RunParams): Promise<LifecycleJobRecord> {
    // Read-only refusal, so it stays ahead of the claim: a device under maintenance answers the specific
    // maintenance message even when two requests arrive together.
    if (MAINTENANCE_GATED_JOB_TYPES.has(params.jobType) && !params.bypassMaintenanceGate) {
      await this.maintenanceGate.assertDeviceNotUnderMaintenance(params.deviceId);
    }

    const claim = await this.deviceClaim.acquire(params.deviceId);
    if (!claim) {
      throw new ConflictException(
        'Another lifecycle request for this server is still being processed. Try again once it has finished.',
      );
    }
    try {
      return await this.runClaimed(params);
    } finally {
      await this.deviceClaim.release(params.deviceId, claim);
    }
  }

  private async runClaimed(params: RunParams): Promise<LifecycleJobRecord> {
    await this.assertNoZctrlSagaInFlight(params.deviceId);
    if (params.expectedDeploymentId !== undefined) await this.assertExpectedRental(params);
    const job: LifecycleJobRecord = LifecycleJobRecord.build({
      jobType: params.jobType,
      phase: LifecycleJobPhase.REQUESTED,
      deviceId: params.deviceId,
      deploymentId: params.deploymentId ?? null,
      organizationId: params.organizationId,
      performedBy: params.performedBy,
      source: params.source,
      payload: this.withAttribution(params.payload, params.performedBy, params.source, params.triggeredByEmail),
    });
    await job.save();

    let prep: PrepareResult = {};
    let dispatchEntered = false;
    let holdCompleted = false;
    let result: ProceedOutcome;
    const prepare = params.prepare;
    const gate = params.gate;
    const hold = params.hold;
    try {
      result = await this.proceed(job, {
        gate: gate ? (jobId) => gate(jobId, params.gateOverride ?? false) : undefined,
        hold: hold
          ? async (jobId) => {
              const reason = await hold(jobId, prep);
              holdCompleted = true;
              return reason;
            }
          : undefined,
        prepare: prepare
          ? async () => {
              prep = await prepare(job.data.id);
              if (prep.deploymentId) {
                job.attachDeployment(prep.deploymentId);
                await job.save();
              }
            }
          : undefined,
        dispatch: (jobId) => {
          dispatchEntered = true;
          return params.dispatch(jobId, prep);
        },
      });
    } catch (error) {
      // The zone controller never accepted the job, so inbound will never fire — signal the orphaned Deployment for billing's refund compensation here.
      this.emitRequestFailure(job);
      if (holdCompleted && prep.deploymentId) await this.clusterNetwork.detach(prep.deploymentId, params.deviceId);
      // prep.deploymentId, not params/job deploymentId: only a deployment this job's prepare created is ours to end.
      const rentalEnded =
        params.jobType === JobType.Provision && prep.deploymentId
          ? await this.endProvisionRentalQuietly(job.data.id, params.deviceId, prep.deploymentId)
          : false;
      if (!rentalEnded && prep.reservationId) await this.endReservationQuietly(prep.reservationId);
      if (dispatchEntered && POWER_FAMILY.has(params.jobType)) {
        try {
          await withPowerChangeSource('lifecycle', () =>
            ActiveRecordRegistry.client.server.updateMany({
              where: {
                deviceId: params.deviceId,
                powerStatus: { in: [...TRANSITIONAL_SERVER_POWER_STATUSES] },
                device: { lastJobId: job.data.id },
              },
              data: { powerStatus: null },
            }),
          );
        } catch (resetError) {
          this.logger.error(
            `Failed to reset transitional powerStatus for device ${params.deviceId}: ${getErrorMessage(resetError)}`,
          );
        }
      }
      throw error;
    }

    if (result.outcome === 'deferred') {
      this.eventBus.emit('lifecycle.deferred', {
        jobId: job.data.id,
        jobType: params.jobType,
        deviceId: params.deviceId,
        deploymentId: job.data.deploymentId ?? null,
        organizationId: params.organizationId,
        source: params.source,
        performedBy: params.performedBy,
        reason: result.reason,
        cause: result.cause,
        deferredBy: result.deferredBy,
      });
      return job;
    }

    if (POWER_FAMILY.has(params.jobType)) {
      await this.watchdogQueue.add(
        POWER_WATCHDOG_JOB,
        { jobId: job.data.id },
        { delay: POWER_SAGA_DEADLINE_MS, jobId: job.data.id },
      );
    }

    this.eventBus.emit('lifecycle.dispatched', {
      jobId: job.data.id,
      jobType: params.jobType,
      deviceId: params.deviceId,
      deploymentId: job.data.deploymentId ?? null,
      organizationId: params.organizationId,
      source: params.source,
      performedBy: params.performedBy,
    });

    return job;
  }

  private emitRequestFailure(job: LifecycleJobRecord, customerNotified?: boolean): void {
    emitLifecycleOutcome(this.eventBus, job, 'dispatch_failed');
    const jobType = job.data.jobType;
    if (jobType !== JobType.Provision && jobType !== JobType.Reprovision) return;
    if (!job.data.deploymentId) return;
    // Skip provision.failed when a reprovision found no active rental at dispatch so the prior customer is not notified.
    if (jobType === JobType.Reprovision && job.data.error === REPROVISION_ACTIVE_DEPLOYMENT_NOT_FOUND) return;
    this.eventBus.emit('provision.failed', {
      jobId: job.data.id,
      jobType,
      deviceId: job.data.deviceId,
      deploymentId: job.data.deploymentId,
      organizationId: job.data.organizationId,
      reason: failureReason(job.data.phase, 'dispatch_failed'),
      error: job.data.error ?? 'lifecycle request failed before dispatch',
      ...(customerNotified === true ? { customerNotified } : {}),
    });
  }

  private async proceed(
    job: LifecycleJobRecord,
    ops: {
      gate?: (jobId: string) => Promise<void>;
      prepare?: () => Promise<void>;
      hold?: (jobId: string) => Promise<string | null>;
      dispatch: (jobId: string) => Promise<void>;
    },
  ): Promise<ProceedOutcome> {
    job.authorize();
    await job.save();

    let deferredReason: string | undefined;
    let deferredBy: string | null = null;
    if (ops.gate) {
      try {
        await ops.gate(job.data.id);
      } catch (error) {
        if (error instanceof LifecycleGateDeferral) {
          if (job.data.jobType === JobType.Provision) {
            deferredReason = error.reason;
            deferredBy = deferringPlugin(error);
          } else {
            this.logger.warn(
              `proceed: gate deferred a ${job.data.jobType} job (${job.data.id}) that cannot be resumed — rejecting`,
            );
            job.abort(error.reason);
            await job.save();
            throw new LifecycleGateRejection(
              `${job.data.jobType} jobs cannot be deferred (resume unsupported): ${error.reason}`,
            );
          }
        } else {
          job.abort(getErrorMessage(error));
          await job.save();
          throw error;
        }
      }
    }

    if (ops.prepare) {
      try {
        await ops.prepare();
      } catch (error) {
        job.abort(getErrorMessage(error));
        await job.save();
        throw error;
      }
    }

    if (deferredReason !== undefined) {
      job.defer(deferredBy);
      await job.save();
      return { outcome: 'deferred', reason: deferredReason, cause: 'gate', deferredBy };
    }

    if (ops.hold) {
      let holdReason: string | null;
      try {
        holdReason = await ops.hold(job.data.id);
      } catch (error) {
        job.abort(getErrorMessage(error));
        await job.save();
        throw error;
      }
      if (holdReason !== null) {
        job.defer(null);
        await job.save();
        return { outcome: 'deferred', reason: holdReason, cause: 'fabric', deferredBy: null };
      }
    }

    job.dispatch();
    await job.save();
    try {
      await ops.dispatch(job.data.id);
    } catch (error) {
      job.fail(getErrorMessage(error));
      await job.save();
      throw error;
    }
    return { outcome: 'dispatched' };
  }

  private provisionAuthorizePayload(
    payload: Omit<HydraOsGateMap['provision.authorize'], 'deploymentId'>,
  ): HydraOsGateMap['provision.authorize'] {
    return { ...payload, deploymentId: '' };
  }

  private requireDeploymentId(deploymentId: string | null | undefined, context: string): string {
    if (!deploymentId) {
      throw new Error(`Missing deployment id for ${context}`);
    }
    return deploymentId;
  }
}
