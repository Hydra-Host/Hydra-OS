import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import {
  DeviceTokenRevocationReason,
  JobType,
  LifecycleJobPhase,
  RequestSource,
  ServerLifecycleStatus,
  ServerPowerStatus,
} from '@repo/database';
import type { JobResultEnvelope } from '@repo/hub-zctrl-protocol';
import {
  DeviceTelemetrySync,
  LIFECYCLE_WATCHDOG_QUEUE,
  LifecycleJobRecord,
  PHONE_HOME_OPERATION,
} from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import {
  currentTransitionCause,
  type TransitionCause,
  withTransitionCause,
} from 'src/devices/device-status-effects/transition-cause';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ReservationRecord } from 'src/reservations/reservation.record';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import type { JobCompletedData } from 'src/zctrl/types/queue.types';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { LifecycleInboundService } from '../inbound/lifecycle-inbound.service';
import { LifecycleService } from '../lifecycle.service';
import { JOB_BLOCKED_DETAIL, jobAt, jobBlockedResult, makeMockClient, setStoredPhase } from './test-helpers';

const stepResult = (over: Partial<JobResultEnvelope> = {}): JobResultEnvelope => ({
  plan_id: 'job-1',
  step_name: 'prepare_storage',
  operation: 'Partition and format disks',
  status: 'running',
  device_id: '123',
  zone_prefix: 'z',
  event_type: 'stage_changed',
  action_type: 'provision',
  attempt: 0,
  timestamp: Date.now() / 1000,
  ...over,
});

const jobCompleted = (over: Partial<JobCompletedData> = {}): JobCompletedData => ({
  plan_id: 'job-1',
  device_id: '123',
  zone_prefix: 'z',
  saga_name: 'provision',
  status: 'complete',
  timestamp: Date.now() / 1000,
  ...over,
});

const lifecyclePrep = { revertRescueBootTarget: vi.fn() };

describe('LifecycleInboundService', () => {
  const eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const prismaTx = { tx: true };
  const prisma = {
    device: { update: vi.fn().mockResolvedValue({}), findUnique: vi.fn().mockResolvedValue(null) },
    server: {
      findUnique: vi.fn(),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    $transaction: vi.fn().mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(prismaTx)),
  };
  const watchdogQueue = { add: vi.fn().mockResolvedValue({ id: 'bull-1' }) };
  const lifecycleService = {
    enqueueLinkedProvision: vi.fn().mockResolvedValue(undefined),
    abortLinkedProvision: vi.fn().mockResolvedValue(undefined),
    releaseTakeoverClaim: vi.fn().mockResolvedValue(undefined),
  };
  const deviceTokens = {
    runWithDeploymentTokenRevocation: vi
      .fn()
      .mockImplementation(async (_args: unknown, action: (tx: unknown) => Promise<unknown>) => action(prismaTx)),
  };

  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const redisPubSub = { publish: vi.fn().mockResolvedValue(undefined) };

  let service: LifecycleInboundService;
  let appendEvent: ReturnType<typeof vi.spyOn>;
  let writeForDevice: Mock;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    prisma.server.findUnique.mockResolvedValue(null);
    writeForDevice = vi.fn().mockResolvedValue({ written: true });
    ActiveRecordRegistry.configureForTest(makeMockClient(), null);
    appendEvent = vi.spyOn(LifecycleJobRecord, 'appendEvent').mockResolvedValue(undefined as never);
    vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValue(true);
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(null);
    vi.spyOn(DeploymentRecord, 'clearScheduledInterruption').mockResolvedValue(undefined);

    const moduleRef = await Test.createTestingModule({
      providers: [
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        { provide: LifecyclePreparationService, useValue: lifecyclePrep },
        LifecycleInboundService,
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: PrismaClient, useValue: prisma },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: watchdogQueue },
        { provide: LifecycleService, useValue: lifecycleService },
        { provide: DeviceTokensService, useValue: deviceTokens },
        { provide: NotificationPublisherService, useValue: { clearHref: vi.fn().mockResolvedValue(undefined) } },
        { provide: RedisPubSubService, useValue: redisPubSub },
        {
          provide: DeviceRecordPublisher,
          useValue: Object.assign(Object.create(DeviceRecordPublisher.prototype), { writeForDevice }),
        },
        { provide: 'LoggerServiceLifecycleInboundService', useValue: logger },
      ],
    }).compile();
    service = moduleRef.get(LifecycleInboundService);
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest(null, null);
  });

  it('stage_changed advances DISPATCHED → RUNNING, records the event, no device write/emit', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(stepResult());

    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', eventType: 'stage_changed', operation: 'Partition and format disks' }),
    );
    expect(job.data.phase).toBe(LifecycleJobPhase.RUNNING);
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('job_blocked records the lock wait with its holder and advances DISPATCHED → RUNNING', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED, JobType.Reboot);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await expect(service.applyStepResult(jobBlockedResult())).resolves.toBe(true);

    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job-1',
        stepName: 'lock_wait',
        eventType: 'job_blocked',
        status: 'blocked',
        operation: JOB_BLOCKED_DETAIL,
      }),
    );
    expect(job.data.phase).toBe(LifecycleJobPhase.RUNNING);
    expect(prisma.device.update).not.toHaveBeenCalled();
  });

  it('job_blocked from a zone controller that names no holder still records the wait', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.Reboot);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(jobBlockedResult({ result: { lock_wait: { lock_key: 'device:123' } } }));

    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'job_blocked', operation: 'waiting for device lock' }),
    );
    expect(job.data.phase).toBe(LifecycleJobPhase.RUNNING);
  });

  it('records a null operation when the step result carries no label', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(stepResult({ operation: undefined }));

    expect(appendEvent).toHaveBeenCalledWith(expect.objectContaining({ operation: null }));
  });

  it('records the step deadline as a date and the warning as sent', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED, JobType.Enrichment);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    const warning = { code: 'PXE-117', message: 'The kernel fell back to DHCP' };

    await service.applyStepResult(stepResult({ deadline_at_ms: 1_790_000_180_000, warning }));

    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ deadlineAt: new Date(1_790_000_180_000), warning }),
    );
  });

  it('records a null deadline and warning for a zone controller that sends neither', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(stepResult());

    expect(appendEvent).toHaveBeenCalledWith(expect.objectContaining({ deadlineAt: null, warning: null }));
  });

  it('reads the zone-controller stamp as the seconds it sends, not as milliseconds', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    const sentAt = new Date('2026-08-11T18:45:12.000Z');

    await service.applyStepResult(stepResult({ timestamp: sentAt.getTime() / 1000 }));

    expect(appendEvent).toHaveBeenCalledWith(expect.objectContaining({ occurredAt: sentAt }));
  });

  it('does not land a step event two generations early, which a seconds-as-ms read would', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(stepResult({ timestamp: Date.now() / 1000 }));

    const { occurredAt } = appendEvent.mock.calls[0][0] as { occurredAt: Date };
    expect(occurredAt.getUTCFullYear()).toBe(new Date().getUTCFullYear());
    expect(Math.abs(Date.now() - occurredAt.getTime())).toBeLessThan(60_000);
  });

  it('reads a saga completion stamp as seconds too', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    const sentAt = new Date('2026-08-11T18:45:12.000Z');

    await service.applyJobCompleted(jobCompleted({ timestamp: sentAt.getTime() / 1000 }));

    expect(appendEvent).toHaveBeenCalledWith(expect.objectContaining({ occurredAt: sentAt }));
  });

  it('warns when a stamp lands a day out, so a wire unit change cannot pass silently', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(stepResult({ timestamp: Date.now() }));

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('check the wire unit'));
  });

  it('stays quiet for a stamp in the right unit', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(stepResult({ timestamp: Date.now() / 1000 }));

    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('job_failed fails a provision and marks the device FAILED + emits provision.failed', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(
      stepResult({ event_type: 'job_failed', status: 'failed', step_name: '__plan__', error: { message: 'boom' } }),
    );

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
          },
        },
      },
    });
    expect(eventBus.emit).toHaveBeenCalledWith(
      'provision.failed',
      expect.objectContaining({ jobId: 'job-1', reason: 'bridge_failed', error: 'boom' }),
    );
  });

  it('stamps the failing job as the cause of the server status writes it makes', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    const causes: (TransitionCause | null)[] = [];
    prisma.server.updateMany.mockImplementation(async () => {
      causes.push(currentTransitionCause());
      return { count: 1 };
    });
    prisma.device.update.mockImplementation(async () => {
      causes.push(currentTransitionCause());
      return {};
    });

    await service.applyStepResult(
      stepResult({ event_type: 'job_failed', status: 'failed', step_name: '__plan__', error: { message: 'boom' } }),
    );

    expect(causes).toEqual([{ jobId: 'job-1' }, { jobId: 'job-1' }]);
    expect(currentTransitionCause()).toBeNull();
  });

  it.each([
    ['a failed reboot (power-only write)', JobType.Reboot, 'job_failed'],
    ['a completed deprovision (INVENTORY write)', JobType.Deprovision, 'completed'],
    ['a completed power_off (power-only write)', JobType.PowerOff, 'completed'],
    ['a completed power_on (power-only write)', JobType.PowerOn, 'completed'],
  ])('stamps no cause on the server writes for %s', async (_label, jobType, outcome) => {
    const job = jobAt(outcome === 'completed' ? LifecycleJobPhase.RUNNING : LifecycleJobPhase.DISPATCHED, jobType);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    const causes: (TransitionCause | null)[] = [];
    const record = async () => {
      causes.push(currentTransitionCause());
      return { count: 1 };
    };
    prisma.server.updateMany.mockImplementation(record);
    prisma.device.update.mockImplementation(record);

    await withTransitionCause({ jobId: 'outer-scope' }, async () => {
      if (outcome === 'completed') {
        const saga = jobType === JobType.Deprovision ? 'deprovision' : 'power_off';
        await service.applyJobCompleted(jobCompleted({ saga_name: saga }));
      } else {
        await service.applyStepResult(
          stepResult({
            action_type: 'reboot',
            event_type: 'job_failed',
            status: 'failed',
            step_name: '__plan__',
            error: { message: 'x' },
          }),
        );
      }
    });

    expect(causes.length).toBeGreaterThan(0);
    expect(causes.every((cause) => cause === null)).toBe(true);
  });

  describe('rescue reboot jobs', () => {
    const rescue = { deploymentId: 'dep-1', layerId: null, priorLayerId: 'layer-live' };
    const rebootJob = (phase: LifecycleJobPhase, payload: Record<string, unknown>) => {
      setStoredPhase(phase);
      return LifecycleJobRecord.build({
        id: 'job-1',
        jobType: JobType.Reboot,
        phase,
        deviceId: 'device-1',
        deploymentId: 'dep-1',
        organizationId: 'org-1',
        performedBy: 'user-1',
        source: RequestSource.API,
        payload,
      });
    };
    const rebootFailed = () =>
      stepResult({
        action_type: 'reboot',
        event_type: 'job_failed',
        status: 'failed',
        step_name: '__plan__',
        error: { message: 'BMC rejected the boot override' },
      });

    it('puts the prior boot target back when the zone controller reports the reboot failed', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
        rebootJob(LifecycleJobPhase.DISPATCHED, { rescue }),
      );

      await service.applyStepResult(rebootFailed());

      expect(lifecyclePrep.revertRescueBootTarget).toHaveBeenCalledWith('device-1', 'job-1', rescue);
    });

    it('puts the prior boot target back when the reboot never reports before the power deadline', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
        rebootJob(LifecycleJobPhase.DISPATCHED, { rescue }),
      );

      await service.checkPowerSagaDeadline('job-1');

      expect(lifecyclePrep.revertRescueBootTarget).toHaveBeenCalledWith('device-1', 'job-1', rescue);
    });

    it('keeps the new boot target when the reboot completes', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
        rebootJob(LifecycleJobPhase.RUNNING, { rescue }),
      );

      await service.applyJobCompleted(jobCompleted({ saga_name: 'reboot' }));

      expect(lifecyclePrep.revertRescueBootTarget).not.toHaveBeenCalled();
    });

    it('touches no boot target when a plain reboot fails', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(rebootJob(LifecycleJobPhase.DISPATCHED, {}));

      await service.applyStepResult(rebootFailed());

      expect(lifecyclePrep.revertRescueBootTarget).not.toHaveBeenCalled();
    });
  });

  it('provision job.completed advances RUNNING → AWAITING_PHONE_HOME (no device write, no completion emit)', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted());

    expect(job.data.phase).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);
    expect(job.data.phoneHomeDeadline).toBeInstanceOf(Date);
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
    expect(watchdogQueue.add).toHaveBeenCalledWith(
      'phone-home-watchdog',
      { jobId: 'job-1' },
      expect.objectContaining({ jobId: 'job-1' }),
    );
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        jobId: 'job-1',
        sagaName: 'phone_home',
        stepName: 'phone_home',
        operation: PHONE_HOME_OPERATION,
        eventType: 'phone_home',
        status: 'running',
        deadlineAt: job.data.phoneHomeDeadline,
      }),
    );
  });

  it('schedules the phone-home watchdog even when the running row fails to append', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    appendEvent.mockImplementation(async (event: { eventType?: string; status?: string }) => {
      if (event.eventType === 'phone_home' && event.status === 'running') throw new Error('append failed');
    });

    await service.applyJobCompleted(jobCompleted()).catch(() => undefined);

    expect(watchdogQueue.add).toHaveBeenCalledWith(
      'phone-home-watchdog',
      { jobId: 'job-1' },
      expect.objectContaining({ jobId: 'job-1' }),
    );
  });

  it('publishes one job event after a job.completed row', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted());

    expect(redisPubSub.publish).toHaveBeenCalledTimes(1);
    expect(redisPubSub.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'job.event.recorded',
        jobId: 'job-1',
        phase: LifecycleJobPhase.AWAITING_PHONE_HOME,
      }),
    );
  });

  it('provision job.completed from DISPATCHED normalizes via RUNNING and reaches AWAITING_PHONE_HOME', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted());

    expect(job.data.phase).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);
    expect(job.data.phoneHomeDeadline).toBeInstanceOf(Date);
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
    expect(watchdogQueue.add).toHaveBeenCalledWith(
      'phone-home-watchdog',
      { jobId: 'job-1' },
      expect.objectContaining({ jobId: 'job-1' }),
    );
  });

  it('provision job.completed completes immediately when the phone-home already landed (server PROVISIONED)', async () => {
    prisma.server.findUnique.mockResolvedValueOnce({ lifecycleStatus: ServerLifecycleStatus.PROVISIONED });
    const job = jobAt(LifecycleJobPhase.RUNNING);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted());

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(redisPubSub.publish).toHaveBeenCalledTimes(1);
    expect(redisPubSub.publish).toHaveBeenCalledWith(expect.objectContaining({ phase: LifecycleJobPhase.COMPLETED }));
    expect(watchdogQueue.add).not.toHaveBeenCalled();
    expect(eventBus.emit).toHaveBeenCalledWith('provision.completed', expect.objectContaining({ jobId: 'job-1' }));
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', eventType: 'phone_home', status: 'complete' }),
    );
    expect(appendEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'phone_home', status: 'running' }),
    );
  });

  it('deprovision job.completed completes the job, sets device INVENTORY, emits deprovision.completed', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.Deprovision);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { lifecycleStatus: ServerLifecycleStatus.INVENTORY },
            update: { lifecycleStatus: ServerLifecycleStatus.INVENTORY },
          },
        },
      },
    });
    expect(eventBus.emit).toHaveBeenCalledWith('deprovision.completed', expect.objectContaining({ jobId: 'job-1' }));
  });

  it('deprovision job_failed quarantines the host (FAILED) and emits deprovision.failed remediation signal', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.Deprovision);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(
      stepResult({
        action_type: 'deprovision',
        event_type: 'job_failed',
        status: 'failed',
        step_name: '__plan__',
        error: { message: 'wipe failed' },
      }),
    );

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
          },
        },
      },
    });
    expect(eventBus.emit).toHaveBeenCalledWith(
      'deprovision.failed',
      expect.objectContaining({
        jobId: 'job-1',
        deviceId: 'device-1',
        deploymentId: 'dep-1',
        organizationId: 'org-1',
        error: 'wipe failed',
      }),
    );
    expect(eventBus.emit).not.toHaveBeenCalledWith('deprovision.completed', expect.anything());
  });

  it('scheduled deprovision job_failed quarantines the host (FAILED) and emits deprovision.failed remediation signal', async () => {
    const job = LifecycleJobRecord.build({
      id: 'job-1',
      jobType: JobType.Deprovision,
      phase: LifecycleJobPhase.SCHEDULED,
      deviceId: 'device-1',
      deploymentId: 'dep-1',
      organizationId: 'org-1',
      performedBy: 'user-1',
      source: RequestSource.API,
      payload: {},
      scheduledAt: new Date(),
    });
    setStoredPhase(LifecycleJobPhase.SCHEDULED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(
      stepResult({
        action_type: 'deprovision',
        event_type: 'job_failed',
        status: 'failed',
        step_name: '__plan__',
        error: { message: 'wipe failed' },
      }),
    );

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
          },
        },
      },
    });
    expect(eventBus.emit).toHaveBeenCalledWith(
      'deprovision.failed',
      expect.objectContaining({
        jobId: 'job-1',
        deviceId: 'device-1',
        deploymentId: 'dep-1',
        organizationId: 'org-1',
        error: 'wipe failed',
      }),
    );
    expect(eventBus.emit).not.toHaveBeenCalledWith('deprovision.completed', expect.anything());
  });

  describe('linked interruptible-provision chaining', () => {
    function linkedDeprovision(phase: LifecycleJobPhase) {
      setStoredPhase(phase);
      return LifecycleJobRecord.build({
        id: 'deprovision-1',
        jobType: JobType.Deprovision,
        phase,
        deviceId: 'host-device',
        deploymentId: 'outgoing-dep',
        organizationId: 'outgoing-org',
        performedBy: 'incoming-user',
        source: RequestSource.API,
        payload: {},
        scheduledAt: new Date(),
        linkedJobId: 'incoming-1',
      });
    }

    it('starts the linked provision once when the outgoing deprovision COMPLETES', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(linkedDeprovision(LifecycleJobPhase.RUNNING));

      await service.applyJobCompleted(jobCompleted({ plan_id: 'deprovision-1', saga_name: 'deprovision' }));

      expect(lifecycleService.enqueueLinkedProvision).toHaveBeenCalledTimes(1);
      expect(lifecycleService.enqueueLinkedProvision).toHaveBeenCalledWith('incoming-1');
      expect(lifecycleService.abortLinkedProvision).not.toHaveBeenCalled();
    });

    it('does not chain a deprovision with no linkedJobId', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
        jobAt(LifecycleJobPhase.RUNNING, JobType.Deprovision),
      );

      await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

      expect(lifecycleService.enqueueLinkedProvision).not.toHaveBeenCalled();
    });

    it('aborts the parked incoming provision when a linked deprovision is swept to ABORTED', async () => {
      const job = linkedDeprovision(LifecycleJobPhase.SCHEDULED);
      job.set({ scheduledAt: new Date(Date.now() - 60 * 60 * 1000) });
      vi.spyOn(LifecycleJobRecord, 'findManyUnscoped').mockResolvedValue([job]);
      vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValue(true);

      await service.sweepStuckJobs();

      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(lifecycleService.abortLinkedProvision).toHaveBeenCalledTimes(1);
      expect(lifecycleService.abortLinkedProvision).toHaveBeenCalledWith(
        'incoming-1',
        expect.stringContaining('deprovision-1'),
      );
      expect(lifecycleService.enqueueLinkedProvision).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalledWith('deprovision.failed', expect.anything());
    });
  });

  it('power_off job.completed settles the device to Off', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.PowerOff);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted({ saga_name: 'power_off' }));

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { powerStatus: ServerPowerStatus.Off },
            update: { powerStatus: ServerPowerStatus.Off },
          },
        },
      },
    });
  });

  it('power_on job.completed settles the device to On', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.PowerOn);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted({ saga_name: 'power_on' }));

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { powerStatus: ServerPowerStatus.On },
            update: { powerStatus: ServerPowerStatus.On },
          },
        },
      },
    });
  });

  it('reboot job.completed leaves the transitional power state for phone-home to resolve', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.Reboot);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted({ saga_name: 'reboot' }));

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(prisma.device.update).not.toHaveBeenCalled();
  });

  it('emits deployment.interruption.completed when a scheduled (interruptible) deprovision completes', async () => {
    const job = LifecycleJobRecord.build({
      id: 'job-1',
      jobType: JobType.Deprovision,
      phase: LifecycleJobPhase.RUNNING,
      deviceId: 'device-1',
      deploymentId: 'dep-1',
      organizationId: 'org-1',
      performedBy: 'user-1',
      source: RequestSource.API,
      payload: {},
      scheduledAt: new Date(),
    });
    setStoredPhase(LifecycleJobPhase.RUNNING);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

    expect(eventBus.emit).toHaveBeenCalledWith('deprovision.completed', expect.objectContaining({ jobId: 'job-1' }));
    expect(eventBus.emit).toHaveBeenCalledWith(
      'deployment.interruption.completed',
      expect.objectContaining({ deploymentId: 'dep-1', organizationId: 'org-1' }),
    );
  });

  it('stage_changed for a rewound (SCHEDULED) job normalizes it forward to RUNNING', async () => {
    const job = jobAt(LifecycleJobPhase.SCHEDULED, JobType.Deprovision);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(stepResult({ action_type: 'deprovision' }));

    expect(job.data.phase).toBe(LifecycleJobPhase.RUNNING);
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('job.completed for a rewound (SCHEDULED) deprovision completes it and ends the still-open deployment', async () => {
    const job = jobAt(LifecycleJobPhase.SCHEDULED, JobType.Deprovision);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    const deployment = {
      data: { reservationId: 'res-1' },
      endDeployment: vi.fn().mockReturnThis(),
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
      deployment as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
    );
    const endReservation = vi.spyOn(ReservationRecord, 'endActiveByIdUnscoped').mockResolvedValue(true);

    await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(deployment.endDeployment).toHaveBeenCalled();
    expect(deployment.save).toHaveBeenCalledWith({ tx: prismaTx });
    expect(endReservation).toHaveBeenCalledWith('res-1', prismaTx);
    expect(eventBus.emit).toHaveBeenCalledWith('deprovision.completed', expect.objectContaining({ jobId: 'job-1' }));
  });

  it('deprovision job.completed ends the linked reservation even when the deployment was already ended', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.Deprovision);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    const deployment = {
      data: { reservationId: 'res-1', endDate: new Date() },
      endDeployment: vi.fn().mockReturnThis(),
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
      deployment as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
    );
    const endReservation = vi.spyOn(ReservationRecord, 'endActiveByIdUnscoped').mockResolvedValue(true);

    await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

    expect(deployment.endDeployment).not.toHaveBeenCalled();
    expect(deployment.save).not.toHaveBeenCalled();
    expect(deviceTokens.runWithDeploymentTokenRevocation).not.toHaveBeenCalled();
    expect(endReservation).toHaveBeenCalledWith('res-1', prismaTx);
  });

  it('lifecycle-only deprovision job.completed ends a rental that raced in mid-wipe', async () => {
    const job = LifecycleJobRecord.build({
      id: 'job-1',
      jobType: JobType.Deprovision,
      phase: LifecycleJobPhase.RUNNING,
      deviceId: 'device-1',
      deploymentId: null,
      organizationId: null,
      performedBy: 'user-1',
      source: RequestSource.API,
      payload: {},
    });
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue({
      id: 'dep-raced',
      customerId: 'org-raced',
    } as Awaited<ReturnType<typeof DeploymentRecord.findAggregateUnscoped>>);
    const deployment = {
      data: { reservationId: null, endDate: null },
      endDeployment: vi.fn().mockReturnThis(),
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
      deployment as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
    );

    await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

    expect(DeploymentRecord.findAggregateUnscoped).toHaveBeenCalledWith({
      where: { endDate: null, server: { deviceId: 'device-1' } },
    });
    expect(DeploymentRecord.findOneUnscoped).toHaveBeenCalledWith({
      where: { id: 'dep-raced', customerId: 'org-raced' },
    });
    expect(deviceTokens.runWithDeploymentTokenRevocation).toHaveBeenCalledWith(
      {
        deviceId: 'device-1',
        reason: DeviceTokenRevocationReason.DEPLOYMENT_ENDED,
        note: 'Deployment ended by deprovision job job-1 (completion converge)',
      },
      expect.any(Function),
    );
    expect(deployment.endDeployment).toHaveBeenCalled();
    expect(deployment.save).toHaveBeenCalledWith({ tx: prismaTx });
  });

  it('deprovision job.completed converges rental end even when the job already failed at dispatch', async () => {
    const job = jobAt(LifecycleJobPhase.FAILED, JobType.Deprovision);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    const deployment = {
      data: { reservationId: 'res-1' },
      endDeployment: vi.fn().mockReturnThis(),
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
      deployment as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
    );
    const endReservation = vi.spyOn(ReservationRecord, 'endActiveByIdUnscoped').mockResolvedValue(true);

    await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(deployment.endDeployment).toHaveBeenCalled();
    expect(deployment.save).toHaveBeenCalledWith({ tx: prismaTx });
    expect(endReservation).toHaveBeenCalledWith('res-1', prismaTx);
    expect(eventBus.emit).not.toHaveBeenCalledWith('deprovision.completed', expect.anything());
    expect(prisma.device.update).not.toHaveBeenCalled();
  });

  it('deprovision job.completed stays completed when the rental-end convergence fails', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.Deprovision);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    const deployment = {
      data: { reservationId: 'res-1', endDate: new Date() },
      endDeployment: vi.fn().mockReturnThis(),
      save: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
      deployment as unknown as Awaited<ReturnType<typeof DeploymentRecord.findOneUnscoped>>,
    );
    vi.spyOn(ReservationRecord, 'endActiveByIdUnscoped').mockRejectedValue(new Error('db down'));

    await expect(service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }))).resolves.not.toThrow();

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(eventBus.emit).toHaveBeenCalledWith('deprovision.completed', expect.objectContaining({ jobId: 'job-1' }));
  });

  it('job_failed for a rewound interruptible deprovision fails it and clears the interruption marker', async () => {
    const job = LifecycleJobRecord.build({
      id: 'job-1',
      jobType: JobType.Deprovision,
      phase: LifecycleJobPhase.SCHEDULED,
      deviceId: 'device-1',
      deploymentId: 'dep-1',
      organizationId: 'org-1',
      performedBy: 'user-1',
      source: RequestSource.API,
      payload: {},
      scheduledAt: new Date(),
    });
    setStoredPhase(LifecycleJobPhase.SCHEDULED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(
      stepResult({ action_type: 'deprovision', event_type: 'job_failed', status: 'failed', step_name: '__plan__' }),
    );

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(DeploymentRecord.clearScheduledInterruption).toHaveBeenCalledWith('dep-1', 'org-1');
  });

  it('regular-step job_failed while RUNNING is a no-op transition that still records the attempt', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(job);

    await service.applyStepResult(
      stepResult({ event_type: 'job_failed', status: 'failed', step_name: 'deploy_os', error: { message: 'retry' } }),
    );

    expect(job.data.phase).toBe(LifecycleJobPhase.RUNNING);
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'job_failed', stepName: 'deploy_os' }),
    );
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();

    await service.applyJobCompleted(jobCompleted());

    expect(job.data.phase).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);
    expect(watchdogQueue.add).toHaveBeenCalledWith(
      'phone-home-watchdog',
      { jobId: 'job-1' },
      expect.objectContaining({ jobId: 'job-1' }),
    );

    await service.applyPhoneHome('device-1');

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(eventBus.emit).toHaveBeenCalledWith('provision.completed', expect.objectContaining({ jobId: 'job-1' }));
    expect(eventBus.emit).not.toHaveBeenCalledWith('provision.failed', expect.anything());
  });

  it('regular-step job_failed while DISPATCHED advances to RUNNING without failing the device', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(
      stepResult({ event_type: 'job_failed', status: 'failed', step_name: 'deploy_os', error: { message: 'retry' } }),
    );

    expect(job.data.phase).toBe(LifecycleJobPhase.RUNNING);
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'job_failed', stepName: 'deploy_os' }),
    );
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('__plan__ job_failed while RUNNING is terminal: fails the job, writes FAILED, emits provision.failed', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(
      stepResult({
        event_type: 'job_failed',
        status: 'failed',
        step_name: '__plan__',
        error: { message: 'exhausted' },
      }),
    );

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
          },
        },
      },
    });
    expect(eventBus.emit).toHaveBeenCalledWith(
      'provision.failed',
      expect.objectContaining({ jobId: 'job-1', error: 'exhausted' }),
    );
  });

  it('ignores a job.completed for a job still REQUESTED (result precedes dispatch)', async () => {
    const job = jobAt(LifecycleJobPhase.REQUESTED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted());

    expect(job.data.phase).toBe(LifecycleJobPhase.REQUESTED);
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('checkPhoneHomeDeadline fails a job still AWAITING_PHONE_HOME and emits provision.failed', async () => {
    const job = jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.checkPhoneHomeDeadline('job-1');

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
          },
        },
      },
    });
    expect(eventBus.emit).toHaveBeenCalledWith(
      'provision.failed',
      expect.objectContaining({ jobId: 'job-1', error: 'phone-home deadline exceeded' }),
    );
  });

  it('checkPhoneHomeDeadline completes (not fails) an AWAITING job whose server is already PROVISIONED', async () => {
    prisma.server.findUnique.mockResolvedValueOnce({ lifecycleStatus: ServerLifecycleStatus.PROVISIONED });
    const job = jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.checkPhoneHomeDeadline('job-1');

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).toHaveBeenCalledWith('provision.completed', expect.objectContaining({ jobId: 'job-1' }));
    expect(eventBus.emit).not.toHaveBeenCalledWith('provision.failed', expect.anything());
  });

  it('checkPhoneHomeDeadline is a no-op once the job has left AWAITING_PHONE_HOME', async () => {
    const job = jobAt(LifecycleJobPhase.COMPLETED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.checkPhoneHomeDeadline('job-1');

    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('checkPowerSagaDeadline fails a still-DISPATCHED power job and clears the transitional power status', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED, JobType.PowerOff);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.checkPowerSagaDeadline('job-1');

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(prisma.device.update).toHaveBeenCalledWith({
      where: { id: 'device-1' },
      data: {
        lastJobId: 'job-1',
        server: {
          upsert: {
            create: { powerStatus: null },
            update: { powerStatus: null },
          },
        },
      },
    });
    expect(eventBus.emit.mock.calls).toEqual([
      [
        'lifecycle.failed',
        expect.objectContaining({
          jobId: 'job-1',
          jobType: JobType.PowerOff,
          aborted: false,
          error: 'power saga deadline exceeded',
          reason: 'deadline_exceeded',
        }),
      ],
    ]);
  });

  it('checkPowerSagaDeadline is a no-op once the power job has resolved', async () => {
    const job = jobAt(LifecycleJobPhase.COMPLETED, JobType.Reboot);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.checkPowerSagaDeadline('job-1');

    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  describe('checkPowerSagaDeadline when a step result moves the job first', () => {
    const powerWatchdogEvent = expect.objectContaining({ sagaName: 'power_watchdog', status: 'failed' });

    it('reloads once and fails the job from the newer phase', async () => {
      const stale = jobAt(LifecycleJobPhase.DISPATCHED, JobType.PowerOff);
      const current = jobAt(LifecycleJobPhase.RUNNING, JobType.PowerOff);
      const find = vi
        .spyOn(LifecycleJobRecord, 'findByIdUnscoped')
        .mockResolvedValueOnce(stale)
        .mockResolvedValueOnce(current);

      await service.checkPowerSagaDeadline('job-1');

      expect(find).toHaveBeenCalledTimes(2);
      expect(current.data.phase).toBe(LifecycleJobPhase.FAILED);
      expect(appendEvent).toHaveBeenCalledWith(powerWatchdogEvent);
      expect(eventBus.emit).toHaveBeenCalledWith('lifecycle.failed', expect.objectContaining({ jobId: 'job-1' }));
    });

    it('drops the deadline without a failure event when the newer phase is terminal', async () => {
      const stale = jobAt(LifecycleJobPhase.DISPATCHED, JobType.PowerOff);
      const current = jobAt(LifecycleJobPhase.COMPLETED, JobType.PowerOff);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValueOnce(stale).mockResolvedValueOnce(current);

      await service.checkPowerSagaDeadline('job-1');

      expect(current.data.phase).toBe(LifecycleJobPhase.COMPLETED);
      expect(appendEvent).not.toHaveBeenCalledWith(powerWatchdogEvent);
      expect(eventBus.emit).not.toHaveBeenCalled();
    });

    it('retries only once, logs the second loss and records no failure event', async () => {
      const client = makeMockClient();
      client.$queryRaw.mockResolvedValue([{ phase: LifecycleJobPhase.AWAITING_PHONE_HOME }]);
      ActiveRecordRegistry.configureForTest(client, null);
      const find = vi
        .spyOn(LifecycleJobRecord, 'findByIdUnscoped')
        .mockResolvedValueOnce(jobAt(LifecycleJobPhase.DISPATCHED, JobType.PowerOff))
        .mockResolvedValueOnce(jobAt(LifecycleJobPhase.RUNNING, JobType.PowerOff));

      await service.checkPowerSagaDeadline('job-1');

      expect(find).toHaveBeenCalledTimes(2);
      expect(client.lifecycleJob.update).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('changed phase again'));
      expect(appendEvent).not.toHaveBeenCalledWith(powerWatchdogEvent);
    });
  });

  it('phone-home completes an AWAITING_PHONE_HOME provision and emits provision.completed', async () => {
    const job = jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME);
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(job);

    await service.applyPhoneHome('device-1');

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ stepName: 'phone_home', operation: PHONE_HOME_OPERATION }),
    );
    expect(eventBus.emit).toHaveBeenCalledWith('provision.completed', expect.objectContaining({ jobId: 'job-1' }));
  });

  it('phone-home racing the watchdog terminalizes once: only the CAS winner emits/side-effects', async () => {
    const phoneHomeJob = jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME);
    const watchdogJob = jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME);
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(phoneHomeJob);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(watchdogJob);

    const claim = vi
      .spyOn(LifecycleJobRecord, 'claimTransition')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await service.applyPhoneHome('device-1');
    await service.checkPhoneHomeDeadline('job-1');

    expect(claim).toHaveBeenCalledTimes(2);
    expect(claim).toHaveBeenNthCalledWith(
      1,
      'job-1',
      LifecycleJobPhase.AWAITING_PHONE_HOME,
      LifecycleJobPhase.COMPLETED,
      undefined,
    );
    expect(claim).toHaveBeenNthCalledWith(
      2,
      'job-1',
      LifecycleJobPhase.AWAITING_PHONE_HOME,
      LifecycleJobPhase.FAILED,
      'phone-home deadline exceeded',
    );

    expect(phoneHomeJob.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(watchdogJob.data.phase).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);

    expect(eventBus.emit).toHaveBeenCalledTimes(2);
    expect(eventBus.emit).toHaveBeenCalledWith('lifecycle.completed', expect.objectContaining({ jobId: 'job-1' }));
    expect(eventBus.emit).toHaveBeenCalledWith('provision.completed', expect.objectContaining({ jobId: 'job-1' }));
    expect(eventBus.emit).not.toHaveBeenCalledWith('provision.failed', expect.anything());
    expect(eventBus.emit).not.toHaveBeenCalledWith('lifecycle.failed', expect.anything());

    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(redisPubSub.publish).toHaveBeenCalledTimes(1);
    expect(redisPubSub.publish).toHaveBeenCalledWith(expect.objectContaining({ phase: LifecycleJobPhase.COMPLETED }));
  });

  it('checkPhoneHomeDeadline publishes no job event when the phone-home callback wins the completion race', async () => {
    prisma.server.findUnique.mockResolvedValueOnce({ lifecycleStatus: ServerLifecycleStatus.PROVISIONED });
    const job = jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
    vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValue(false);

    await service.checkPhoneHomeDeadline('job-1');

    expect(redisPubSub.publish).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
    expect(job.data.phase).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);
  });

  it('tolerates a missing LifecycleJob (legacy/autonomous flow)', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(null);
    await expect(service.applyStepResult(stepResult())).resolves.toBe(false);
    expect(appendEvent).not.toHaveBeenCalled();
  });

  it('ignores a transition for an already-terminal job', async () => {
    const job = jobAt(LifecycleJobPhase.COMPLETED);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted({ status: 'failed', error: { message: 'late' } }));

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('inventory collection job_failed fails the job without touching the device', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED, JobType.InventoryCollection);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(
      stepResult({
        action_type: 'inventory_collection',
        event_type: 'job_failed',
        status: 'failed',
        step_name: '__plan__',
        error: { message: 'bmc unreachable' },
      }),
    );

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(job.data.error).toBe('bmc unreachable');
    expect(appendEvent).toHaveBeenCalledWith(expect.objectContaining({ sagaName: 'inventory_collection' }));
    expect(prisma.server.createMany).not.toHaveBeenCalled();
    expect(prisma.server.updateMany).not.toHaveBeenCalled();
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit.mock.calls).toEqual([
      [
        'lifecycle.failed',
        expect.objectContaining({
          jobId: 'job-1',
          jobType: JobType.InventoryCollection,
          aborted: false,
          error: 'bmc unreachable',
          reason: 'bridge_failed',
        }),
      ],
    ]);
  });

  it('benchmarks job.completed completes the job with no phone-home wait and no device write', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.Benchmarks);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyJobCompleted(jobCompleted({ saga_name: 'benchmarks' }));

    expect(job.data.phase).toBe(LifecycleJobPhase.COMPLETED);
    expect(watchdogQueue.add).not.toHaveBeenCalled();
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit.mock.calls).toEqual([
      ['lifecycle.completed', expect.objectContaining({ jobId: 'job-1', jobType: JobType.Benchmarks })],
    ]);
  });

  it('benchmarks job_failed fails the job without touching the device', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED, JobType.Benchmarks);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await service.applyStepResult(
      stepResult({
        action_type: 'benchmarks',
        event_type: 'job_failed',
        status: 'failed',
        step_name: '__plan__',
        error: { message: 'gpu stress run failed' },
      }),
    );

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(job.data.error).toBe('gpu stress run failed');
    expect(appendEvent).toHaveBeenCalledWith(expect.objectContaining({ sagaName: 'benchmarks' }));
    expect(prisma.server.createMany).not.toHaveBeenCalled();
    expect(prisma.server.updateMany).not.toHaveBeenCalled();
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit.mock.calls).toEqual([
      [
        'lifecycle.failed',
        expect.objectContaining({
          jobId: 'job-1',
          jobType: JobType.Benchmarks,
          aborted: false,
          error: 'gpu stress run failed',
        }),
      ],
    ]);
  });

  it('sweepStuckJobs fails a stuck InventoryCollection job without touching the device', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED, JobType.InventoryCollection);
    job.set({ updatedAt: new Date(Date.now() - 31 * 60 * 1000) });
    vi.spyOn(LifecycleJobRecord, 'findManyUnscoped').mockResolvedValue([job]);

    await expect(service.sweepStuckJobs()).resolves.toBe(1);

    expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
    expect(job.data.error).toBe('no zone controller response after dispatch');
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: 'stuck_sweep', error: 'no zone controller response after dispatch' }),
    );
    expect(prisma.server.createMany).not.toHaveBeenCalled();
    expect(prisma.server.updateMany).not.toHaveBeenCalled();
    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(eventBus.emit.mock.calls).toEqual([
      [
        'lifecycle.failed',
        expect.objectContaining({
          jobId: 'job-1',
          jobType: JobType.InventoryCollection,
          aborted: false,
          error: 'no zone controller response after dispatch',
          reason: 'deadline_exceeded',
        }),
      ],
    ]);
  });

  describe('device_record republish', () => {
    const expectRepublishedAfterStatusWrite = () => {
      expect(writeForDevice).toHaveBeenCalledExactlyOnceWith('device-1', { requestId: 'job-1' });
      expect(writeForDevice.mock.invocationCallOrder[0]).toBeGreaterThan(
        prisma.device.update.mock.invocationCallOrder[0],
      );
    };

    it('republishes after a provision job_failed writes FAILED', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(jobAt(LifecycleJobPhase.DISPATCHED));

      await service.applyStepResult(
        stepResult({ event_type: 'job_failed', status: 'failed', step_name: '__plan__', error: { message: 'boom' } }),
      );

      expectRepublishedAfterStatusWrite();
    });

    it('republishes after a completed deprovision writes INVENTORY', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
        jobAt(LifecycleJobPhase.RUNNING, JobType.Deprovision),
      );

      await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

      expectRepublishedAfterStatusWrite();
    });

    it('does not republish after a power-only write', async () => {
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
        jobAt(LifecycleJobPhase.RUNNING, JobType.PowerOff),
      );

      await service.applyJobCompleted(jobCompleted({ saga_name: 'power_off' }));

      expect(prisma.device.update).toHaveBeenCalled();
      expect(writeForDevice).not.toHaveBeenCalled();
    });

    it('only warns when the republish fails, and still fails the job and emits provision.failed', async () => {
      const job = jobAt(LifecycleJobPhase.DISPATCHED);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);
      writeForDevice.mockRejectedValue(new Error('redis down'));

      await expect(
        service.applyStepResult(
          stepResult({ event_type: 'job_failed', status: 'failed', step_name: '__plan__', error: { message: 'boom' } }),
        ),
      ).resolves.toBeDefined();

      expect(job.data.phase).toBe(LifecycleJobPhase.FAILED);
      expect(eventBus.emit).toHaveBeenCalledWith('provision.failed', expect.objectContaining({ jobId: 'job-1' }));
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Failed to republish device_record'), 'job-1');
    });
  });

  describe('a save that finds the job in another phase', () => {
    const findJobs = (...jobs: LifecycleJobRecord[]) => {
      const find = vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped');
      for (const job of jobs) find.mockResolvedValueOnce(job);
      return find;
    };

    it('writes nothing and runs no side effect when job.completed read a stale phase of a deprovision', async () => {
      const stale = jobAt(LifecycleJobPhase.RUNNING, JobType.Deprovision);
      const current = jobAt(LifecycleJobPhase.FAILED, JobType.Deprovision);
      const find = findJobs(stale, current);

      await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

      expect(find).toHaveBeenCalledTimes(2);
      expect(writeForDevice).not.toHaveBeenCalled();
      expect(eventBus.emit).not.toHaveBeenCalled();
      expect(watchdogQueue.add).not.toHaveBeenCalled();
      expect(lifecycleService.enqueueLinkedProvision).not.toHaveBeenCalled();
      expect(current.data.phase).toBe(LifecycleJobPhase.FAILED);
    });

    it('reloads the job once and moves it from the newer phase', async () => {
      const stale = jobAt(LifecycleJobPhase.DISPATCHED);
      const current = jobAt(LifecycleJobPhase.RUNNING);
      const find = findJobs(stale, current);

      await service.applyJobCompleted(jobCompleted());

      expect(find).toHaveBeenCalledTimes(2);
      expect(current.data.phase).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);
      expect(watchdogQueue.add).toHaveBeenCalledTimes(1);
      expect(redisPubSub.publish).toHaveBeenCalledTimes(1);
      expect(redisPubSub.publish).toHaveBeenCalledWith(
        expect.objectContaining({ phase: LifecycleJobPhase.AWAITING_PHONE_HOME }),
      );
    });

    it('does not move a job back to RUNNING when a step result read a stale phase', async () => {
      const stale = jobAt(LifecycleJobPhase.DISPATCHED);
      const current = jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME);
      findJobs(stale, current);
      const client = makeMockClient();
      ActiveRecordRegistry.configureForTest(client, null);
      setStoredPhase(LifecycleJobPhase.AWAITING_PHONE_HOME);

      await service.applyStepResult(stepResult());

      expect(current.data.phase).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);
      expect(client.lifecycleJob.create).not.toHaveBeenCalled();
      expect(client.lifecycleJob.update).not.toHaveBeenCalled();
    });

    it('retries only once, logs the second loss and publishes nothing', async () => {
      const client = makeMockClient();
      client.$queryRaw.mockResolvedValue([{ phase: LifecycleJobPhase.AWAITING_PHONE_HOME }]);
      ActiveRecordRegistry.configureForTest(client, null);
      const find = findJobs(jobAt(LifecycleJobPhase.DISPATCHED), jobAt(LifecycleJobPhase.DISPATCHED));

      await service.applyStepResult(stepResult());

      expect(find).toHaveBeenCalledTimes(2);
      expect(client.lifecycleJob.update).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('changed phase again'));
      expect(redisPubSub.publish).not.toHaveBeenCalled();
    });

    it('leaves no phone-home row behind when the completing save is refused', async () => {
      prisma.server.findUnique.mockResolvedValue({ lifecycleStatus: ServerLifecycleStatus.PROVISIONED });
      const client = makeMockClient();
      client.$queryRaw.mockResolvedValue([{ phase: LifecycleJobPhase.FAILED }]);
      ActiveRecordRegistry.configureForTest(client, null);
      findJobs(jobAt(LifecycleJobPhase.RUNNING), jobAt(LifecycleJobPhase.RUNNING));

      await service.applyJobCompleted(jobCompleted());

      expect(appendEvent).not.toHaveBeenCalledWith(expect.objectContaining({ eventType: 'phone_home' }));
      expect(eventBus.emit).not.toHaveBeenCalled();
    });

    it('ends the deployment of a deprovision that completed in a newer phase of the row', async () => {
      const stale = jobAt(LifecycleJobPhase.RUNNING, JobType.Deprovision);
      const current = jobAt(LifecycleJobPhase.COMPLETED, JobType.Deprovision);
      findJobs(stale, current);
      const ensure = vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(null);

      await service.applyJobCompleted(jobCompleted({ saga_name: 'deprovision' }));

      expect(ensure).toHaveBeenCalled();
    });
  });
});
