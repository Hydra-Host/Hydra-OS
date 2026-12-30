import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { Test, TestingModule } from '@nestjs/testing';
import { JobStatus, JobType, ServerLifecycleStatus } from '@repo/database';
import { DeviceTelemetrySync, LifecycleJobRecord } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { SAGA_PLAN_STEP_NAME } from '@repo/utils';
import { REDIS_CLIENT, REDIS_CONFIG } from 'src/common/redis';
import { SealedEnvelopeService } from 'src/crypto/sealed-envelope.service';
import { DeviceSecretAuditService } from 'src/device-secret/device-secret-audit.service';
import { DeviceTestRunsService } from 'src/device-test-runs/device-test-runs.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { currentTransitionCause, type TransitionCause } from 'src/devices/device-status-effects/transition-cause';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { LifecycleInboundService } from 'src/lifecycle/inbound/lifecycle-inbound.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlResultsConsumer } from '../zctrl-results.consumer';
import { zctrlQueueServiceProvider, stubCorrelationMode } from './zctrl-results-test-helpers';

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440042';
/** In production plan_id = Job.id = device UUID. */
const PLAN = DEVICE_UUID;
const ZONE = 'zone-uuid-1';
const ZCTRL_PLAN = 'zctrl-minted-plan-id';

function makeStepResultJob(overrides: Record<string, unknown> = {}) {
  return {
    name: 'job.result',
    data: {
      plan_id: PLAN,
      step_name: 'disk_wipe',
      status: 'complete',
      device_id: DEVICE_UUID,
      zone_prefix: ZONE,
      event_type: 'stage_changed',
      action_type: 'commission',
      result: null,
      error: null,
      attempt: 0,
      metadata: null,
      timestamp: Date.now(),
      ...overrides,
    },
  };
}

function makeJobCompletedJob(overrides: Record<string, unknown> = {}) {
  return {
    name: 'job.completed',
    data: {
      plan_id: PLAN,
      device_id: DEVICE_UUID,
      zone_prefix: ZONE,
      saga_name: 'commission',
      status: 'complete',
      duration_seconds: 10,
      error: null,
      metadata: null,
      timestamp: Date.now(),
      ...overrides,
    },
  };
}

describe('ZctrlResultsConsumer — Commission Job lifecycle', () => {
  let prisma: {
    device: { update: Mock; findUnique: Mock };
    server: { updateMany: Mock; createMany: Mock; findUnique: Mock; count: Mock };
    job: { findUnique: Mock; updateMany: Mock };
    deployment: { findFirst: Mock; update: Mock };
  };
  let sanitization: { createFromStepResult: Mock; persistPending: Mock };
  let findByIdUnscoped: ReturnType<typeof vi.spyOn>;
  let writeForDevice: Mock;
  let logger: { log: Mock; warn: Mock; error: Mock; debug: Mock; verbose: Mock; setContext: Mock };
  let processResult: (job: unknown) => Promise<void>;
  let eventBus: { emit: Mock; on: Mock; off: Mock };

  async function buildConsumer(): Promise<void> {
    findByIdUnscoped = vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(null);
    logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      verbose: vi.fn(),
      setContext: vi.fn().mockReturnThis(),
    };
    prisma = {
      device: {
        update: vi.fn().mockResolvedValue({}),
        findUnique: vi.fn().mockResolvedValue({ id: DEVICE_UUID, zoneId: ZONE }),
      },
      server: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
        findUnique: vi.fn().mockResolvedValue({ lifecycleStatus: 'FAILED' }),
        count: vi.fn().mockResolvedValue(0),
      },
      job: {
        findUnique: vi.fn().mockResolvedValue({ deviceId: DEVICE_UUID, device: { zoneId: ZONE } }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      deployment: {
        findFirst: vi.fn().mockResolvedValue({ id: 'deployment-1' }),
        update: vi.fn().mockResolvedValue({}),
      },
    };
    writeForDevice = vi.fn().mockResolvedValue({ written: true });
    logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      verbose: vi.fn(),
      setContext: vi.fn().mockReturnThis(),
    };
    sanitization = {
      createFromStepResult: vi.fn().mockResolvedValue(undefined),
      persistPending: vi.fn().mockResolvedValue(undefined),
    };

    eventBus = { emit: vi.fn(), on: vi.fn(), off: vi.fn() };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        zctrlQueueServiceProvider(),
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        ZctrlResultsConsumer,
        { provide: JobLogWriterService, useValue: { write: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: SealedEnvelopeService,
          useValue: { isZoneEnrolled: vi.fn().mockResolvedValue(false), openZctrlToHub: vi.fn() },
        },
        { provide: PrismaClient, useValue: prisma },
        {
          provide: REDIS_CONFIG,
          useValue: { host: 'localhost', port: 6379, password: '', tls: false, url: '', username: '' },
        },
        { provide: REDIS_CLIENT, useValue: { set: vi.fn(), get: vi.fn(), del: vi.fn() } },
        { provide: ZoneCryptoConfig, useValue: { privateKey: null } },
        { provide: DiscoveryIngressService, useValue: { handleDiscoveryComplete: vi.fn() } },
        { provide: ZctrlNetworkScanService, useValue: { storeScanResult: vi.fn() } },
        { provide: DeviceTestRunsService, useValue: { update: vi.fn() } },
        { provide: SanitizationReportService, useValue: sanitization },
        {
          provide: QualifyOrchestrationService,
          useValue: { isQualifyDevice: vi.fn().mockResolvedValue(false), handleQualifyFailure: vi.fn() },
        },
        { provide: RenderRequestDispatcher, useValue: { dispatch: vi.fn() } },
        {
          provide: DeviceTokensService,
          useValue: {
            revokeHydraOsLiveTokensForDevice: vi.fn().mockResolvedValue(undefined),
          },
        },
        { provide: RedisPubSubService, useValue: { publish: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: LifecycleInboundService,
          useValue: {
            applyStepResult: vi.fn().mockResolvedValue(false),
            applyJobCompleted: vi.fn().mockResolvedValue(false),
            applyPhoneHome: vi.fn(),
          },
        },
        {
          provide: DeviceRecordPublisher,
          useValue: Object.assign(Object.create(DeviceRecordPublisher.prototype), { writeForDevice }),
        },
        { provide: DeviceSecretAuditService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
        { provide: 'LoggerServiceZctrlResultsConsumer', useValue: logger },
        { provide: PLUGIN_EVENT_BUS, useValue: eventBus },
      ],
    }).compile();

    const consumer = module.get(ZctrlResultsConsumer);
    processResult = (consumer as unknown as { processResult: (job: unknown) => Promise<void> }).processResult.bind(
      consumer,
    );
  }

  async function buildConsumerIn(mode: 'observe' | 'enforce'): Promise<void> {
    stubCorrelationMode(mode);
    await buildConsumer();
  }

  beforeEach(() => buildConsumer());

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('marks the Commission Job Completed when the wipe saga finishes', async () => {
    await processResult(makeJobCompletedJob({ saga_name: 'commission', status: 'complete' }));

    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: PLAN,
        jobType: JobType.Commission,
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.Completed },
    });
    expect(eventBus.emit.mock.calls).toEqual([
      [
        'lifecycle.completed',
        {
          jobId: PLAN,
          jobType: JobType.Commission,
          deviceId: PLAN,
          deploymentId: null,
          organizationId: null,
          durationMs: null,
        },
      ],
    ]);
  });

  it('marks the Commission Job Failed when the wipe saga fails', async () => {
    await processResult(
      makeJobCompletedJob({ saga_name: 'commission', status: 'failed', error: { message: 'bmc unreachable' } }),
    );

    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: PLAN,
        jobType: JobType.Commission,
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.Failed, error: 'bmc unreachable' },
    });
    expect(eventBus.emit).toHaveBeenCalledWith(
      'lifecycle.failed',
      expect.objectContaining({
        jobId: PLAN,
        jobType: JobType.Commission,
        aborted: false,
        reason: 'bridge_failed',
        error: 'bmc unreachable',
      }),
    );
  });

  it('marks the dispatched Reboot Job Completed when the reboot saga finishes', async () => {
    await processResult(makeJobCompletedJob({ saga_name: 'reboot', status: 'complete' }));

    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: PLAN,
        jobType: { in: [JobType.Reboot, JobType.Provision] },
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.Completed },
    });
  });

  it('marks the dispatched Reboot Job Failed with the saga error when the reboot saga fails', async () => {
    await processResult(
      makeJobCompletedJob({ saga_name: 'reboot', status: 'failed', error: { message: 'bmc unreachable' } }),
    );

    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: PLAN,
        jobType: { in: [JobType.Reboot, JobType.Provision] },
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.Failed, error: 'bmc unreachable' },
    });
  });

  it('logs a dispatched Job settle failure without failing the handler', async () => {
    prisma.job.updateMany.mockRejectedValue(new Error('db down'));

    await processResult(makeJobCompletedJob({ saga_name: 'reboot', status: 'complete' }));

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('db down'), undefined, PLAN);
  });

  it('attributes the commission FAILED status write to the plan', async () => {
    let cause: TransitionCause | null = null;
    prisma.server.updateMany.mockImplementation(async () => {
      cause = currentTransitionCause();
      return { count: 1 };
    });

    await processResult(
      makeJobCompletedJob({ saga_name: 'commission', status: 'failed', error: { message: 'bmc unreachable' } }),
    );

    expect(cause).toEqual({ jobId: PLAN });
  });

  it('marks the Commission Job Failed on the plan-level commission job_failed result', async () => {
    await processResult(
      makeStepResultJob({
        event_type: 'job_failed',
        status: 'failed',
        step_name: SAGA_PLAN_STEP_NAME,
        error: { message: 'bmc auth failed' },
      }),
    );

    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: PLAN,
        jobType: JobType.Commission,
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.Failed, error: 'bmc auth failed' },
    });
  });

  it('leaves the Commission Job open on a retryable commission step failure', async () => {
    await processResult(
      makeStepResultJob({
        event_type: 'job_failed',
        status: 'failed',
        step_name: 'disk_wipe',
        error: { message: 'wipe timed out' },
      }),
    );

    expect(prisma.job.updateMany).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('persists the held wipe report when a post-wipe plan-level commission failure creates the FAILED server row', async () => {
    prisma.server.createMany.mockResolvedValue({ count: 1 });

    await processResult(
      makeStepResultJob({
        event_type: 'job_failed',
        status: 'failed',
        step_name: SAGA_PLAN_STEP_NAME,
        error: { message: 'collector timed out' },
      }),
    );

    expect(prisma.server.createMany).toHaveBeenCalledWith({
      data: [{ deviceId: DEVICE_UUID, lifecycleStatus: 'FAILED' }],
      skipDuplicates: true,
    });
    expect(sanitization.persistPending).toHaveBeenCalledWith(DEVICE_UUID);
  });

  it('does not look for held wipe reports when the server row already existed', async () => {
    await processResult(
      makeStepResultJob({
        event_type: 'job_failed',
        status: 'failed',
        step_name: SAGA_PLAN_STEP_NAME,
        error: { message: 'collector timed out' },
      }),
    );

    expect(prisma.server.updateMany).toHaveBeenCalled();
    expect(sanitization.persistPending).not.toHaveBeenCalled();
  });

  it('marks the Commission Job InProgress with lastCompletedStep on stage_changed complete', async () => {
    await processResult(
      makeStepResultJob({
        event_type: 'stage_changed',
        status: 'complete',
        step_name: 'disk_wipe',
      }),
    );

    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: PLAN,
        jobType: JobType.Commission,
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.InProgress, lastCompletedStep: 'disk_wipe' },
    });
  });

  it('marks the Commission Job InProgress without lastCompletedStep on stage_changed running', async () => {
    await processResult(
      makeStepResultJob({
        event_type: 'stage_changed',
        status: 'running',
        step_name: 'disk_wipe',
      }),
    );

    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: PLAN,
        jobType: JobType.Commission,
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.InProgress },
    });
  });

  it('does not settle the Commission Job when the plan/device gate skips', async () => {
    prisma.job.findUnique.mockRejectedValue(new Error('db down'));

    await processResult(
      makeStepResultJob({
        event_type: 'stage_changed',
        status: 'complete',
        step_name: 'disk_wipe',
      }),
    );

    expect(prisma.job.updateMany).not.toHaveBeenCalled();
  });

  it('rethrows when a terminal Commission Job settle fails', async () => {
    prisma.job.updateMany.mockRejectedValue(new Error('db down'));

    await expect(processResult(makeJobCompletedJob({ saga_name: 'commission', status: 'complete' }))).rejects.toThrow(
      'db down',
    );
  });

  it('accepts a terminal Commission Job settle no-op (already settled)', async () => {
    prisma.job.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      processResult(makeJobCompletedJob({ saga_name: 'commission', status: 'complete' })),
    ).resolves.toBeUndefined();
    expect(prisma.job.updateMany).toHaveBeenCalledWith({
      where: {
        id: PLAN,
        jobType: JobType.Commission,
        status: { in: [JobStatus.Pending, JobStatus.InProgress] },
      },
      data: { status: JobStatus.Completed },
    });
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('a stale failed deprovision result leaves a qualified, unacknowledged device at inventory', async () => {
    prisma.server.updateMany.mockResolvedValue({ count: 0 });
    prisma.server.count.mockResolvedValue(1);

    await processResult(makeJobCompletedJob({ saga_name: 'deprovision', status: 'failed' }));

    expect(prisma.server.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ NOT: { lifecycleStatus: 'INVENTORY', device: { role: null } } }),
      }),
    );
    expect(prisma.server.count).toHaveBeenCalledWith({
      where: {
        deviceId: DEVICE_UUID,
        device: { deletedAt: null },
        AND: [{ lifecycleStatus: 'INVENTORY', device: { role: null } }],
      },
    });
    expect(prisma.device.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { lastJobId: PLAN } }));
  });

  it('a failed result that matched nothing still stamps lastJobId when the device is not a held qualified device', async () => {
    prisma.server.updateMany.mockResolvedValue({ count: 0 });
    prisma.server.count.mockResolvedValue(0);

    await processResult(makeJobCompletedJob({ saga_name: 'deprovision', status: 'failed' }));

    expect(prisma.device.update).toHaveBeenCalledWith(expect.objectContaining({ data: { lastJobId: PLAN } }));
  });

  it('a non-failed lifecycle write carries no qualified-device guard', async () => {
    await processResult(makeJobCompletedJob({ saga_name: 'deprovision', status: 'complete' }));

    expect(prisma.server.updateMany).toHaveBeenCalled();
    for (const [args] of prisma.server.updateMany.mock.calls) {
      expect(args.where).not.toHaveProperty('NOT');
    }
  });

  it.each(['provision', 'deprovision', 'commission'])(
    'refuses to fail a device on a %s job_failed when neither a Job nor a LifecycleJob row exists for the plan',
    async (saga) => {
      await buildConsumerIn('observe');
      prisma.job.findUnique.mockResolvedValue(null);

      await processResult(
        makeStepResultJob({
          plan_id: ZCTRL_PLAN,
          event_type: 'job_failed',
          status: 'failed',
          action_type: saga,
          step_name: 'agent_wait',
          error: { message: 'Agent wait exceeded hard cap (3600s): no local gRPC session' },
        }),
      );

      expect(prisma.server.createMany).not.toHaveBeenCalled();
      expect(prisma.server.updateMany).not.toHaveBeenCalled();
      expect(prisma.device.update).not.toHaveBeenCalled();
      expect(prisma.job.updateMany).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('refusing to fail device'),
        undefined,
        ZCTRL_PLAN,
      );
    },
  );

  it.each(['provision', 'deprovision'])(
    'refuses a %s job_failed result in enforce mode when neither a Job nor a LifecycleJob row exists for the plan',
    async (saga) => {
      await buildConsumerIn('enforce');
      prisma.job.findUnique.mockResolvedValue(null);

      await processResult(
        makeStepResultJob({
          plan_id: ZCTRL_PLAN,
          event_type: 'job_failed',
          status: 'failed',
          action_type: saga,
          step_name: 'agent_wait',
          error: { message: 'Agent wait exceeded hard cap (3600s): no local gRPC session' },
        }),
      );

      expect(prisma.server.createMany).not.toHaveBeenCalled();
      expect(prisma.server.updateMany).not.toHaveBeenCalled();
      expect(prisma.device.update).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('refusing result for device'),
        undefined,
        ZCTRL_PLAN,
      );
      expect(logger.error).not.toHaveBeenCalledWith(
        expect.stringContaining('refusing to fail device'),
        undefined,
        ZCTRL_PLAN,
      );
    },
  );

  it('still refuses to fail a device on a commission job_failed in enforce mode', async () => {
    await buildConsumerIn('enforce');
    prisma.job.findUnique.mockResolvedValue(null);

    await processResult(
      makeStepResultJob({
        plan_id: ZCTRL_PLAN,
        event_type: 'job_failed',
        status: 'failed',
        action_type: 'commission',
        step_name: 'agent_wait',
        error: { message: 'Agent wait exceeded hard cap (3600s): no local gRPC session' },
      }),
    );

    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('refusing to fail device'), undefined, ZCTRL_PLAN);
  });

  it('fails the device when only a LifecycleJob row binds the plan', async () => {
    prisma.job.findUnique.mockResolvedValue(null);
    findByIdUnscoped.mockResolvedValue({ data: { deviceId: DEVICE_UUID } });

    await processResult(
      makeStepResultJob({
        event_type: 'job_failed',
        status: 'failed',
        action_type: 'provision',
        step_name: SAGA_PLAN_STEP_NAME,
        error: { message: 'deploy failed' },
      }),
    );

    expect(prisma.server.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.FAILED } }),
    );
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('refusing to fail device'), undefined, PLAN);
  });

  it('still lets an uncorrelated plan drive a non-failing lifecycle write in observe mode', async () => {
    await buildConsumerIn('observe');
    prisma.job.findUnique.mockResolvedValue(null);

    await processResult(makeJobCompletedJob({ saga_name: 'deprovision', status: 'complete' }));

    expect(prisma.device.update).toHaveBeenCalled();
  });

  describe('device_record republish', () => {
    const jobFailed = (action_type: string) =>
      makeStepResultJob({
        action_type,
        event_type: 'job_failed',
        status: 'failed',
        step_name: SAGA_PLAN_STEP_NAME,
        error: { message: 'boom' },
      });
    const deployOsComplete = () =>
      makeStepResultJob({
        action_type: 'provision',
        event_type: 'stage_changed',
        step_name: 'deploy_os',
        status: 'complete',
      });
    const expectRepublishedAfterStatusWrite = () => {
      expect(writeForDevice).toHaveBeenCalledExactlyOnceWith(DEVICE_UUID, { requestId: PLAN });
      expect(writeForDevice.mock.invocationCallOrder[0]).toBeGreaterThan(
        Math.max(...prisma.device.update.mock.invocationCallOrder),
      );
    };

    it.each(['provision', 'deprovision'])('republishes after a %s job_failed status write', async (action) => {
      await processResult(jobFailed(action));

      expectRepublishedAfterStatusWrite();
    });

    it('republishes after a failed provision saga', async () => {
      await processResult(makeJobCompletedJob({ saga_name: 'provision', status: 'failed', error: { message: 'x' } }));

      expect(writeForDevice).toHaveBeenCalledExactlyOnceWith(DEVICE_UUID, { requestId: PLAN });
    });

    it('republishes after a completed deprovision returns the device to inventory', async () => {
      await processResult(makeJobCompletedJob({ saga_name: 'deprovision', status: 'complete' }));

      expect(writeForDevice).toHaveBeenCalledExactlyOnceWith(DEVICE_UUID, { requestId: PLAN });
    });

    it('does not republish for a plan bound to another device', async () => {
      prisma.job.findUnique.mockResolvedValue({
        deviceId: '550e8400-e29b-41d4-a716-446655440099',
        device: { zoneId: ZONE },
      });

      await processResult(jobFailed('provision'));

      expect(writeForDevice).not.toHaveBeenCalled();
    });

    it('only warns when the republish fails, keeping the committed status write', async () => {
      writeForDevice.mockRejectedValue(new Error('redis down'));

      await processResult(jobFailed('provision'));

      expect(logger.warn).toHaveBeenCalledWith(
        `Failed to republish device_record for lifecycle failed of ${DEVICE_UUID}: redis down`,
        PLAN,
      );
      expect(logger.error).not.toHaveBeenCalledWith(
        expect.stringContaining('Failed to update device'),
        undefined,
        PLAN,
      );
      expect(prisma.server.updateMany).toHaveBeenCalled();
      expect(prisma.device.update).toHaveBeenCalledWith({
        where: { id: DEVICE_UUID, deletedAt: null },
        data: { lastJobId: PLAN },
      });
    });

    it('does not republish when the device is missing or soft-deleted', async () => {
      prisma.device.findUnique.mockImplementation(
        async (args: { where: { deletedAt?: null }; select: { lastJobId?: boolean } }) => {
          if (args.select.lastJobId) return { id: DEVICE_UUID, lastJobId: null };
          if (args.where.deletedAt === null) return null;
          return { id: DEVICE_UUID, zoneId: ZONE };
        },
      );

      await processResult(jobFailed('provision'));

      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('missing or soft-deleted device'), PLAN);
      expect(writeForDevice).not.toHaveBeenCalled();
    });

    it('republishes after deploy_os completes', async () => {
      await processResult(deployOsComplete());

      expect(writeForDevice).toHaveBeenCalledExactlyOnceWith(DEVICE_UUID, { requestId: PLAN });
    });

    it('only warns when the deploy_os republish fails', async () => {
      writeForDevice.mockRejectedValue(new Error('redis down'));

      await expect(processResult(deployOsComplete())).resolves.toBeUndefined();

      const republishWarns = logger.warn.mock.calls.filter(([message]) =>
        String(message).startsWith('Failed to republish device_record'),
      );
      expect(republishWarns).toEqual([
        [expect.stringContaining('Failed to republish device_record for deploy_os complete of'), PLAN],
      ]);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('republishes after a failed commission moves the server to FAILED', async () => {
      await processResult(makeJobCompletedJob({ saga_name: 'commission', status: 'failed', error: { message: 'x' } }));

      expectRepublishedAfterStatusWrite();
    });

    it('does not republish a failure held at inventory for a qualified device awaiting acknowledge', async () => {
      prisma.server.updateMany.mockResolvedValue({ count: 0 });
      prisma.server.count.mockResolvedValue(1);

      await processResult(makeJobCompletedJob({ saga_name: 'deprovision', status: 'failed' }));

      expect(writeForDevice).not.toHaveBeenCalled();
    });

    it('does not republish a superseded commission failure that wrote nothing', async () => {
      prisma.server.updateMany.mockResolvedValue({ count: 0 });

      await processResult(makeJobCompletedJob({ saga_name: 'commission', status: 'failed', error: { message: 'x' } }));

      expect(writeForDevice).not.toHaveBeenCalled();
    });
  });
});
