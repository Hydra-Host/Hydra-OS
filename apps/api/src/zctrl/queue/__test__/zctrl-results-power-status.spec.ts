import { Test, TestingModule } from '@nestjs/testing';
import { JobStatus, LifecycleJobPhase, ServerPowerStatus } from '@repo/database';
import { DeviceTelemetrySync, LifecycleJobRecord } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { REDIS_CLIENT, REDIS_CONFIG } from 'src/common/redis';
import { SealedEnvelopeService } from 'src/crypto/sealed-envelope.service';
import { DeviceSecretAuditService } from 'src/device-secret/device-secret-audit.service';
import { DeviceTestRunsService } from 'src/device-test-runs/device-test-runs.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { currentTransitionCause, type TransitionCause } from 'src/devices/device-status-effects/transition-cause';
import { DEVICE_HEALTH_RECORDED } from 'src/events/events.types';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { LifecycleInboundService } from 'src/lifecycle/inbound/lifecycle-inbound.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlCommissioningService } from '../../lifecycle/commissioning.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlResultsConsumer } from '../zctrl-results.consumer';
import { provisionJob, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440042';

function makeStepResultJob(overrides: Record<string, unknown> = {}) {
  return {
    name: 'job.result',
    data: {
      plan_id: 'plan-1',
      step_name: 'power_on',
      status: 'running',
      device_id: DEVICE_UUID,
      zone_prefix: '1-1-1',
      event_type: 'stage_changed',
      action_type: 'reboot',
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
      plan_id: 'plan-1',
      device_id: DEVICE_UUID,
      zone_prefix: '1-1-1',
      saga_name: 'reboot',
      status: 'complete',
      duration_seconds: 10,
      error: null,
      metadata: null,
      timestamp: Date.now(),
      ...overrides,
    },
  };
}

type PowerRow = { powerStatus: ServerPowerStatus | null };

function powerRowUpdateMany(row: PowerRow) {
  return ({ where, data }: { where: { powerStatus?: ServerPowerStatus }; data: PowerRow }) => {
    if (where.powerStatus !== undefined && where.powerStatus !== row.powerStatus) return Promise.resolve({ count: 0 });
    Object.assign(row, data);
    return Promise.resolve({ count: 1 });
  };
}

describe('ZctrlResultsConsumer — power status updates', () => {
  let consumer: ZctrlResultsConsumer;
  let prisma: {
    device: { update: Mock; findUnique: Mock };
    server: { updateMany: Mock; createMany: Mock };
    job: { findUnique: Mock };
    lifecycleJob: { findUnique: Mock };
    operatingSystem: { findUnique: Mock };
    deviceHealthCheck: { create: Mock };
    deployment: { findFirst: Mock };
  };
  let processResult: (job: unknown) => Promise<void>;
  let publish: Mock;
  let applyJobCompleted: Mock;
  let loggerWarn: Mock;
  let findByIdUnscoped: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    publish = vi.fn().mockResolvedValue(undefined);
    applyJobCompleted = vi.fn().mockResolvedValue(false);
    loggerWarn = vi.fn();
    prisma = {
      device: {
        update: vi.fn().mockResolvedValue({}),
        findUnique: vi.fn().mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1' }),
      },
      server: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      job: { findUnique: vi.fn().mockResolvedValue({ deviceId: DEVICE_UUID }) },
      lifecycleJob: { findUnique: vi.fn().mockResolvedValue(null) },
      operatingSystem: { findUnique: vi.fn() },
      deviceHealthCheck: { create: vi.fn().mockResolvedValue({}) },
      deployment: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    findByIdUnscoped = vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(null);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        zctrlQueueServiceProvider(),
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        ZctrlResultsConsumer,
        { provide: JobLogWriterService, useValue: { write: vi.fn() } },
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
        { provide: SanitizationReportService, useValue: { createFromStepResult: vi.fn() } },
        { provide: ZctrlCommissioningService, useValue: { enqueueQualifyProvision: vi.fn() } },
        {
          provide: QualifyOrchestrationService,
          useValue: { isQualifyDevice: vi.fn().mockResolvedValue(false), handleQualifyFailure: vi.fn() },
        },
        { provide: RenderRequestDispatcher, useValue: { dispatch: vi.fn() } },
        {
          provide: DeviceTokensService,
          useValue: { revokeHydraOsLiveTokensForDevice: vi.fn().mockResolvedValue(undefined) },
        },
        { provide: RedisPubSubService, useValue: { publish } },
        {
          provide: LifecycleInboundService,
          useValue: {
            applyStepResult: vi.fn().mockResolvedValue(false),
            applyJobCompleted,
            applyPhoneHome: vi.fn(),
          },
        },
        {
          provide: DeviceRecordPublisher,
          useValue: Object.assign(Object.create(DeviceRecordPublisher.prototype), {
            writeForDevice: vi.fn().mockResolvedValue({ written: true }),
          }),
        },
        { provide: DeviceSecretAuditService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: 'LoggerServiceZctrlResultsConsumer',
          useValue: {
            log: vi.fn(),
            warn: loggerWarn,
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    consumer = module.get(ZctrlResultsConsumer);
    processResult = (consumer as any).processResult.bind(consumer);
  });

  afterEach(() => vi.restoreAllMocks());

  describe('step result power status updates', () => {
    it('updates powerStatus to PoweringOn on power_on step running', async () => {
      await processResult(
        makeStepResultJob({
          action_type: 'reboot',
          step_name: 'power_on',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.PoweringOn },
      });
    });

    it('updates powerStatus to PoweringOff on power_off step running', async () => {
      await processResult(
        makeStepResultJob({
          action_type: 'reboot',
          step_name: 'power_off',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.PoweringOff },
      });
    });

    it('updates powerStatus to Off on verify_power_off step complete', async () => {
      await processResult(
        makeStepResultJob({
          action_type: 'reboot',
          step_name: 'verify_power_off',
          status: 'complete',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.Off },
      });
    });

    it('updates for power_on saga', async () => {
      await processResult(
        makeStepResultJob({
          action_type: 'power_on',
          step_name: 'power_on',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.PoweringOn },
      });
    });

    it('updates powerStatus to On on verify_power_on step complete for power_on saga', async () => {
      await processResult(
        makeStepResultJob({
          action_type: 'power_on',
          step_name: 'verify_power_on',
          status: 'complete',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.On },
      });
    });

    it('does not update powerStatus on verify_power_on step complete for reboot saga', async () => {
      await processResult(
        makeStepResultJob({
          action_type: 'reboot',
          step_name: 'verify_power_on',
          status: 'complete',
        }),
      );

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
    });

    it('updates for power_off saga', async () => {
      await processResult(
        makeStepResultJob({
          action_type: 'power_off',
          step_name: 'power_off',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.PoweringOff },
      });
    });

    it('does not update for unmapped step names', async () => {
      await processResult(
        makeStepResultJob({
          action_type: 'reboot',
          step_name: 'some_unknown_step',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
    });

    it('silently no-ops when the device has no Server row (updateMany count=0, never creates one)', async () => {
      prisma.server.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        processResult(makeStepResultJob({ action_type: 'reboot', step_name: 'power_on', status: 'running' })),
      ).resolves.toBeUndefined();

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.PoweringOn },
      });
    });
  });

  describe('handleJobCompleted updates', () => {
    it('attributes a legacy provision failure status write to its plan', async () => {
      const causes: (TransitionCause | null)[] = [];
      prisma.server.updateMany.mockImplementation(async () => {
        causes.push(currentTransitionCause());
        return { count: 1 };
      });

      await processResult(makeJobCompletedJob({ saga_name: 'provision', status: 'failed', error: { message: 'x' } }));

      expect(causes).toContainEqual({ jobId: 'plan-1' });
      expect(currentTransitionCause()).toBeNull();
    });

    it('stamps no cause on a legacy non-FAILED lifecycle write', async () => {
      const causes: (TransitionCause | null)[] = [];
      prisma.server.updateMany.mockImplementation(async () => {
        causes.push(currentTransitionCause());
        return { count: 1 };
      });

      await processResult(makeJobCompletedJob({ saga_name: 'deprovision', status: 'complete' }));

      expect(causes.length).toBeGreaterThan(0);
      expect(causes.every((cause) => cause === null)).toBe(true);
    });

    it('clears powerStatus to unknown on reboot failure', async () => {
      await processResult(
        makeJobCompletedJob({
          saga_name: 'reboot',
          status: 'failed',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: null },
      });
    });

    it('does NOT update powerStatus on a successful reboot outside a live OS rescue (relies on phone-home)', async () => {
      await processResult(
        makeJobCompletedJob({
          saga_name: 'reboot',
          status: 'complete',
        }),
      );

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
    });

    it('sets On on successful power_on', async () => {
      await processResult(
        makeJobCompletedJob({
          saga_name: 'power_on',
          status: 'complete',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.On },
      });
    });

    it('sets Off on successful power_off', async () => {
      await processResult(
        makeJobCompletedJob({
          saga_name: 'power_off',
          status: 'complete',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.Off },
      });
    });

    it('clears powerStatus to unknown on power_on failure', async () => {
      await processResult(
        makeJobCompletedJob({
          saga_name: 'power_on',
          status: 'failed',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: null },
      });
    });

    it('clears powerStatus to unknown on power_off failure', async () => {
      await processResult(
        makeJobCompletedJob({
          saga_name: 'power_off',
          status: 'failed',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: null },
      });
    });
  });

  describe('completed reboot of a live OS rescue', () => {
    const activeDeploymentQuery = {
      where: { server: { deviceId: DEVICE_UUID }, endDate: null },
      orderBy: { startDate: 'desc' },
      select: { rescueLayer: { select: { slug: true } } },
    };

    it.each([false, true])(
      'a completed reboot of a device whose active deployment rescues into Hydra OS Live settles PoweringOn to On (engine handled: %s)',
      async (engineHandled) => {
        const row: PowerRow = { powerStatus: ServerPowerStatus.PoweringOn };
        prisma.server.updateMany.mockImplementation(powerRowUpdateMany(row));
        applyJobCompleted.mockResolvedValue(engineHandled);
        prisma.deployment.findFirst.mockResolvedValue({ rescueLayer: { slug: 'brokkr-live' } });

        await processResult(makeJobCompletedJob({ saga_name: 'reboot', status: 'complete' }));

        expect(prisma.deployment.findFirst).toHaveBeenCalledWith(activeDeploymentQuery);
        expect(prisma.server.updateMany).toHaveBeenCalledWith({
          where: { deviceId: DEVICE_UUID, device: { deletedAt: null }, powerStatus: ServerPowerStatus.PoweringOn },
          data: { powerStatus: ServerPowerStatus.On },
        });
        expect(row.powerStatus).toBe(ServerPowerStatus.On);
      },
    );

    it.each([ServerPowerStatus.Off, ServerPowerStatus.On])(
      'a completed reboot into a live OS rescue does not overwrite a status that already moved on (%s)',
      async (powerStatus) => {
        const row: PowerRow = { powerStatus };
        prisma.server.updateMany.mockImplementation(powerRowUpdateMany(row));
        prisma.deployment.findFirst.mockResolvedValue({ rescueLayer: { slug: 'brokkr-live' } });

        await processResult(makeJobCompletedJob({ saga_name: 'reboot', status: 'complete' }));

        expect(row.powerStatus).toBe(powerStatus);
      },
    );

    it('a completed reboot with the lifecycle override brokkr-discovery leaves the status unchanged', async () => {
      prisma.deployment.findFirst.mockResolvedValue({ rescueLayer: { slug: 'brokkr-discovery' } });

      await processResult(makeJobCompletedJob({ saga_name: 'reboot', status: 'complete' }));

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
    });

    it('a completed reboot with no active deployment leaves the status unchanged', async () => {
      await processResult(makeJobCompletedJob({ saga_name: 'reboot', status: 'complete' }));

      expect(prisma.deployment.findFirst).toHaveBeenCalledWith(activeDeploymentQuery);
      expect(prisma.server.updateMany).not.toHaveBeenCalled();
    });

    it('a completed reboot whose rescue layer read fails leaves the status unchanged and resolves', async () => {
      prisma.deployment.findFirst.mockRejectedValue(new Error('connection reset'));

      await expect(
        processResult(makeJobCompletedJob({ saga_name: 'reboot', status: 'complete' })),
      ).resolves.toBeUndefined();

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
    });

    it('a failed reboot clears the power status without reading the rescue layer', async () => {
      prisma.deployment.findFirst.mockResolvedValue({ rescueLayer: { slug: 'brokkr-live' } });

      await processResult(makeJobCompletedJob({ saga_name: 'reboot', status: 'failed' }));

      expect(prisma.deployment.findFirst).not.toHaveBeenCalled();
      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: null },
      });
    });
  });

  describe('plan_id correlation (C11)', () => {
    it('refuses to mutate when plan is bound to a different device', async () => {
      prisma.job.findUnique.mockResolvedValue({
        deviceId: 'other-device-uuid',
      });

      await processResult(
        makeJobCompletedJob({
          saga_name: 'power_off',
          status: 'complete',
          device_id: DEVICE_UUID,
        }),
      );

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
    });

    it('proceeds when plan and device match', async () => {
      prisma.job.findUnique.mockResolvedValue({
        deviceId: DEVICE_UUID,
      });

      await processResult(
        makeJobCompletedJob({
          saga_name: 'power_off',
          status: 'complete',
          device_id: DEVICE_UUID,
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.Off },
      });
    });

    it('allows a zone-level Job with no device binding', async () => {
      prisma.job.findUnique.mockResolvedValue({
        deviceId: null,
      });

      await processResult(
        makeJobCompletedJob({
          saga_name: 'power_off',
          status: 'complete',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalled();
    });
  });

  describe('device_health power status sync', () => {
    const makeHealthJob = (poweredOn: boolean | null) => ({
      name: 'device_health',
      data: {
        job_id: 'health-1',
        device_id: DEVICE_UUID,
        zone_prefix: '1-1-1',
        powered_on: poweredOn,
      },
    });

    it('syncs powerStatus from a health check, the only writer for a device that never runs a power op', async () => {
      await processResult(makeHealthJob(true));

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: {
          deviceId: DEVICE_UUID,
          device: { deletedAt: null },
          OR: [{ powerStatus: { not: ServerPowerStatus.On } }, { powerStatus: null }],
        },
        data: { powerStatus: ServerPowerStatus.On },
      });
    });

    it('publishes the health event to the supplier and the active customer', async () => {
      prisma.device.findUnique.mockResolvedValue({
        id: DEVICE_UUID,
        zoneId: '1-1-1',
        supplierId: 'org-supplier',
        server: { deployments: [{ customerId: 'org-customer' }] },
      });
      prisma.deviceHealthCheck.create.mockResolvedValue({
        id: 'hc-1',
        testedAt: new Date('2026-09-16T12:00:00.000Z'),
      });

      await processResult(makeHealthJob(true));

      expect(publish).toHaveBeenCalledWith({
        type: DEVICE_HEALTH_RECORDED,
        deviceId: DEVICE_UUID,
        organizationId: 'org-customer',
        supplierId: 'org-supplier',
        healthCheckId: 'hc-1',
        testedAt: '2026-09-16T12:00:00.000Z',
      });
    });

    it('writes Off when the health check reports the box down', async () => {
      await processResult(makeHealthJob(false));

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: {
          deviceId: DEVICE_UUID,
          device: { deletedAt: null },
          OR: [{ powerStatus: { not: ServerPowerStatus.Off } }, { powerStatus: null }],
        },
        data: { powerStatus: ServerPowerStatus.Off },
      });
    });

    it.each([
      ['On', true, ServerPowerStatus.On],
      ['Off', false, ServerPowerStatus.Off],
    ])(
      'matches a never-observed row whose powerStatus is still null when reporting %s, so a new device is not stranded',
      async (_label, poweredOn, expected) => {
        await processResult(makeHealthJob(poweredOn));

        const { where } = prisma.server.updateMany.mock.calls[0][0];
        expect(where.OR).toContainEqual({ powerStatus: null });
        expect(where.OR).toContainEqual({ powerStatus: { not: expected } });
        expect(where).not.toHaveProperty('powerStatus');
      },
    );

    it.each([
      ['a lossy link', { pxe_link_clean: false }, false],
      ['a clean link', { pxe_link_clean: true }, true],
      ['a zone controller that predates the pxe link probe', {}, null],
    ])('records the pxe link flag from %s on the health row', async (_label, extra, expected) => {
      const job = makeHealthJob(true);
      await processResult({ ...job, data: { ...job.data, ...extra } });

      expect(prisma.deviceHealthCheck.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ pxeLinkClean: expected }) }),
      );
    });

    it('leaves powerStatus alone when the health check could not determine it', async () => {
      await processResult(makeHealthJob(null));

      expect(prisma.deviceHealthCheck.create).toHaveBeenCalled();
      expect(prisma.server.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('stale and superseded plan guard', () => {
    const OLD_PLAN = 'plan-old';
    const NEW_PLAN = 'plan-new';
    const OLD_AT = new Date('2026-09-17T10:00:00Z');
    const NEW_AT = new Date('2026-09-17T11:00:00Z');

    function seedLifecyclePlans(phases: Record<string, LifecycleJobPhase> = {}) {
      prisma.job.findUnique.mockResolvedValue(null);
      findByIdUnscoped.mockImplementation((id: string) =>
        Promise.resolve(id === OLD_PLAN || id === NEW_PLAN ? provisionJob(id, DEVICE_UUID) : null),
      );
      prisma.lifecycleJob.findUnique.mockImplementation(({ where }: { where: { id: string } }) => {
        if (where.id === OLD_PLAN) {
          return Promise.resolve({ createdAt: OLD_AT, phase: phases[OLD_PLAN] ?? LifecycleJobPhase.RUNNING });
        }
        if (where.id === NEW_PLAN) {
          return Promise.resolve({ createdAt: NEW_AT, phase: phases[NEW_PLAN] ?? LifecycleJobPhase.RUNNING });
        }
        return Promise.resolve(null);
      });
    }

    function seedLegacyPlans(statuses: Record<string, JobStatus> = {}) {
      prisma.job.findUnique.mockImplementation(({ where }: { where: { id: string } }) => {
        if (where.id === OLD_PLAN) {
          return Promise.resolve({
            deviceId: DEVICE_UUID,
            createdAt: OLD_AT,
            status: statuses[OLD_PLAN] ?? JobStatus.InProgress,
          });
        }
        if (where.id === NEW_PLAN) {
          return Promise.resolve({
            deviceId: DEVICE_UUID,
            createdAt: NEW_AT,
            status: statuses[NEW_PLAN] ?? JobStatus.InProgress,
          });
        }
        return Promise.resolve(null);
      });
    }

    it('skips a stale provision power_off stage event superseded by a newer deprovision LifecycleJob', async () => {
      prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: NEW_PLAN });
      seedLifecyclePlans({ [OLD_PLAN]: LifecycleJobPhase.RUNNING, [NEW_PLAN]: LifecycleJobPhase.COMPLETED });

      await processResult(
        makeStepResultJob({
          plan_id: OLD_PLAN,
          action_type: 'provision',
          step_name: 'power_off',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
      expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('Skipping stale powerStatus write'), OLD_PLAN);
    });

    it('skips a stale reboot power_on stage event superseded by a newer power_off LifecycleJob', async () => {
      prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: NEW_PLAN });
      seedLifecyclePlans();

      await processResult(
        makeStepResultJob({
          plan_id: OLD_PLAN,
          action_type: 'reboot',
          step_name: 'power_on',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
      expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('Skipping stale powerStatus write'), OLD_PLAN);
    });

    it('skips a stale power_off stage event when a newer legacy Job owns lastJobId', async () => {
      prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: NEW_PLAN });
      seedLegacyPlans();

      await processResult(
        makeStepResultJob({
          plan_id: OLD_PLAN,
          action_type: 'power_off',
          step_name: 'power_off',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
    });

    it('writes powerStatus when the incoming stage event belongs to the current active plan', async () => {
      prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: OLD_PLAN });
      seedLifecyclePlans({ [OLD_PLAN]: LifecycleJobPhase.RUNNING });

      await processResult(
        makeStepResultJob({
          plan_id: OLD_PLAN,
          action_type: 'power_off',
          step_name: 'power_off',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.PoweringOff },
      });
    });

    it('writes powerStatus for a forward plan newer than lastJobId', async () => {
      prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: OLD_PLAN });
      seedLifecyclePlans({ [OLD_PLAN]: LifecycleJobPhase.COMPLETED, [NEW_PLAN]: LifecycleJobPhase.RUNNING });

      await processResult(
        makeStepResultJob({
          plan_id: NEW_PLAN,
          action_type: 'power_off',
          step_name: 'verify_power_off',
          status: 'complete',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.Off },
      });
    });

    it.each([LifecycleJobPhase.COMPLETED, LifecycleJobPhase.FAILED, LifecycleJobPhase.ABORTED])(
      'skips an out-of-order stage event for the current plan once its LifecycleJob is terminal (%s)',
      async (phase) => {
        prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: OLD_PLAN });
        seedLifecyclePlans({ [OLD_PLAN]: phase });

        await processResult(
          makeStepResultJob({
            plan_id: OLD_PLAN,
            action_type: 'power_off',
            step_name: 'power_off',
            status: 'running',
          }),
        );

        expect(prisma.server.updateMany).not.toHaveBeenCalled();
        expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('is already terminal'), OLD_PLAN);
      },
    );

    it.each([JobStatus.Completed, JobStatus.Failed])(
      'skips an out-of-order stage event for the current plan once its legacy Job is terminal (%s)',
      async (status) => {
        prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: OLD_PLAN });
        seedLegacyPlans({ [OLD_PLAN]: status });

        await processResult(
          makeStepResultJob({
            plan_id: OLD_PLAN,
            action_type: 'power_off',
            step_name: 'power_off',
            status: 'running',
          }),
        );

        expect(prisma.server.updateMany).not.toHaveBeenCalled();
        expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('is already terminal'), OLD_PLAN);
      },
    );

    it('still writes powerStatus while a LifecycleJob is in non-terminal AWAITING_PHONE_HOME', async () => {
      prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: OLD_PLAN });
      seedLifecyclePlans({ [OLD_PLAN]: LifecycleJobPhase.AWAITING_PHONE_HOME });

      await processResult(
        makeStepResultJob({
          plan_id: OLD_PLAN,
          action_type: 'provision',
          step_name: 'power_on',
          status: 'running',
        }),
      );

      expect(prisma.server.updateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
        data: { powerStatus: ServerPowerStatus.PoweringOn },
      });
    });

    it.each([
      ['power_on', 'complete'],
      ['power_on', 'failed'],
      ['power_off', 'complete'],
      ['power_off', 'failed'],
      ['reboot', 'failed'],
    ] as const)('skips a superseded legacy job.completed power write (%s %s)', async (sagaName, status) => {
      prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: NEW_PLAN });
      seedLegacyPlans();

      await processResult(makeJobCompletedJob({ plan_id: OLD_PLAN, saga_name: sagaName, status }));

      expect(prisma.server.updateMany).not.toHaveBeenCalled();
      expect(loggerWarn).toHaveBeenCalledWith(expect.stringContaining('Skipping stale powerStatus write'), OLD_PLAN);
    });

    it('skips a superseded reboot live-OS rescue power settle when a newer plan owns lastJobId', async () => {
      prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: NEW_PLAN });
      seedLifecyclePlans();
      prisma.deployment.findFirst.mockResolvedValue({ rescueLayer: { slug: 'brokkr-live' } });

      await processResult(makeJobCompletedJob({ plan_id: OLD_PLAN, saga_name: 'reboot', status: 'complete' }));

      expect(prisma.deployment.findFirst).not.toHaveBeenCalled();
      expect(prisma.server.updateMany).not.toHaveBeenCalled();
      expect(loggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('Skipping stale rescue powerStatus settle'),
        OLD_PLAN,
      );
    });
  });
});
