import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { JobType, LifecycleJobPhase } from '@repo/database';
import {
  DeviceTelemetrySync,
  LIFECYCLE_WATCHDOG_QUEUE,
  LifecycleJobRecord,
  PLAN_CANCEL_EVENT_TYPE,
} from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LifecycleInboundService } from '../inbound/lifecycle-inbound.service';
import { LifecycleService } from '../lifecycle.service';
import { jobAt, makeMockClient } from './test-helpers';

const lifecyclePrep = { revertRescueBootTarget: vi.fn() };

describe('LifecycleInboundService.recordPlanCancelled', () => {
  const eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
  const prisma = { device: { findUnique: vi.fn().mockResolvedValue({ supplierId: 'supplier-1' }) } };
  const lifecycleService = {
    enqueueLinkedProvision: vi.fn(),
    abortLinkedProvision: vi.fn(),
    releaseTakeoverClaim: vi.fn(),
  };
  const redisPubSub = { publish: vi.fn().mockResolvedValue(undefined) };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  let service: LifecycleInboundService;
  let claim: ReturnType<typeof vi.spyOn>;
  let appendEvent: ReturnType<typeof vi.spyOn>;
  let clearInterruption: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest(makeMockClient(), null);
    claim = vi.spyOn(LifecycleJobRecord, 'claimTransition').mockResolvedValue(true);
    appendEvent = vi.spyOn(LifecycleJobRecord, 'appendEvent').mockResolvedValue(undefined);
    clearInterruption = vi.spyOn(DeploymentRecord, 'clearScheduledInterruption').mockResolvedValue(undefined);

    const moduleRef = await Test.createTestingModule({
      providers: [
        LifecycleInboundService,
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: LifecyclePreparationService, useValue: lifecyclePrep },
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
        { provide: PrismaClient, useValue: prisma },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: { add: vi.fn() } },
        { provide: LifecycleService, useValue: lifecycleService },
        { provide: DeviceTokensService, useValue: { runWithDeploymentTokenRevocation: vi.fn() } },
        { provide: NotificationPublisherService, useValue: { clearHref: vi.fn() } },
        { provide: RedisPubSubService, useValue: redisPubSub },
        {
          provide: DeviceRecordPublisher,
          useValue: Object.assign(Object.create(DeviceRecordPublisher.prototype), {
            writeForDevice: vi.fn().mockResolvedValue({ written: true }),
          }),
        },
        { provide: 'LoggerServiceLifecycleInboundService', useValue: logger },
      ],
    }).compile();
    service = moduleRef.get(LifecycleInboundService);
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest(null, null);
  });

  it('moves a RUNNING provision to ABORTED, stamps the event and tells the deployment', async () => {
    const job = jobAt(LifecycleJobPhase.RUNNING, JobType.Provision);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(true);

    expect(claim).toHaveBeenCalledWith(
      'job-1',
      LifecycleJobPhase.RUNNING,
      LifecycleJobPhase.ABORTED,
      'Cancelled by operator',
    );
    expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', eventType: PLAN_CANCEL_EVENT_TYPE, status: 'cancelled' }),
    );
    expect(eventBus.emit).toHaveBeenCalledWith('provision.failed', expect.objectContaining({ jobId: 'job-1' }));
  });

  it('reports a cancelled enrichment as an aborted lifecycle failure, not a deadline', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
      jobAt(LifecycleJobPhase.DISPATCHED, JobType.Enrichment),
    );

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(true);

    expect(eventBus.emit).toHaveBeenCalledWith(
      'lifecycle.failed',
      expect.objectContaining({
        jobId: 'job-1',
        jobType: JobType.Enrichment,
        aborted: true,
        reason: 'aborted',
        error: 'Cancelled by operator',
      }),
    );
  });

  it('puts the prior rescue boot target back when a DISPATCHED rescue reboot is cancelled', async () => {
    const rescue = { deploymentId: 'dep-1', layerId: 'layer-live', priorLayerId: null };
    const job = jobAt(LifecycleJobPhase.DISPATCHED, JobType.Reboot);
    job.set({ payload: { rescue } });
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(true);

    expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
    expect(lifecyclePrep.revertRescueBootTarget).toHaveBeenCalledWith('device-1', 'job-1', rescue);
  });

  it('touches no boot target when a plain reboot is cancelled', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(
      jobAt(LifecycleJobPhase.DISPATCHED, JobType.Reboot),
    );

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(true);

    expect(lifecyclePrep.revertRescueBootTarget).not.toHaveBeenCalled();
  });

  it('aborts the parked incoming provision when a linked DISPATCHED deprovision is cancelled', async () => {
    const job = jobAt(LifecycleJobPhase.DISPATCHED, JobType.Deprovision);
    job.set({ linkedJobId: 'incoming-1' });
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(true);

    expect(lifecycleService.abortLinkedProvision).toHaveBeenCalledWith('incoming-1', expect.stringContaining('job-1'));
  });

  it('aborts a REQUESTED provision that never dispatched and runs the sweep effects', async () => {
    const job = jobAt(LifecycleJobPhase.REQUESTED, JobType.Provision);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(true);

    expect(claim).toHaveBeenCalledWith(
      'job-1',
      LifecycleJobPhase.REQUESTED,
      LifecycleJobPhase.ABORTED,
      'Cancelled by operator',
    );
    expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', eventType: PLAN_CANCEL_EVENT_TYPE, status: 'cancelled' }),
    );
    expect(redisPubSub.publish).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: 'job-1', phase: LifecycleJobPhase.ABORTED }),
    );
    expect(eventBus.emit).toHaveBeenCalledWith('provision.failed', expect.objectContaining({ jobId: 'job-1' }));
  });

  it.each([LifecycleJobPhase.DEFERRED, LifecycleJobPhase.AUTHORIZING])(
    'aborts a provision cancelled while %s and tells the deployment without clearing an interruption',
    async (phase) => {
      const job = jobAt(phase, JobType.Provision);
      vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(job);

      await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(true);

      expect(claim).toHaveBeenCalledWith('job-1', phase, LifecycleJobPhase.ABORTED, 'Cancelled by operator');
      expect(job.data.phase).toBe(LifecycleJobPhase.ABORTED);
      expect(appendEvent).toHaveBeenCalledWith(
        expect.objectContaining({ jobId: 'job-1', eventType: PLAN_CANCEL_EVENT_TYPE, status: 'cancelled' }),
      );
      expect(eventBus.emit).toHaveBeenCalledWith('provision.failed', expect.objectContaining({ jobId: 'job-1' }));
      expect(clearInterruption).not.toHaveBeenCalled();
    },
  );

  it('clears the scheduled interruption of a SCHEDULED job it aborts', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(jobAt(LifecycleJobPhase.SCHEDULED));

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(true);

    expect(clearInterruption).toHaveBeenCalledWith('dep-1', 'org-1');
  });

  it('leaves a job that already settled alone', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(jobAt(LifecycleJobPhase.COMPLETED));

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(false);

    expect(claim).not.toHaveBeenCalled();
    expect(appendEvent).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('records nothing for a job awaiting phone-home, which has no ABORTED edge', async () => {
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(jobAt(LifecycleJobPhase.AWAITING_PHONE_HOME));

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(false);

    expect(claim).not.toHaveBeenCalled();
    expect(appendEvent).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('nothing to abort'));
  });

  it('records nothing when another writer settled the job first', async () => {
    claim.mockResolvedValue(false);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(jobAt(LifecycleJobPhase.RUNNING));

    await expect(service.recordPlanCancelled('job-1', 'Cancelled by operator')).resolves.toBe(false);

    expect(appendEvent).not.toHaveBeenCalled();
  });
});
