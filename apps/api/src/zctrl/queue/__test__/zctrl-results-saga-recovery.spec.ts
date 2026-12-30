import { Test, TestingModule } from '@nestjs/testing';
import { ServerLifecycleStatus } from '@repo/database';
import { DeviceTelemetrySync, LifecycleJobRecord } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { isRecord, SAGA_PLAN_STEP_NAME } from '@repo/utils';
import { REDIS_CLIENT, REDIS_CONFIG } from 'src/common/redis';
import { SealedEnvelopeService } from 'src/crypto/sealed-envelope.service';
import { DeviceSecretAuditService } from 'src/device-secret/device-secret-audit.service';
import { DeviceTestRunsService } from 'src/device-test-runs/device-test-runs.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { LifecycleInboundService } from 'src/lifecycle/inbound/lifecycle-inbound.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlResultsConsumer, type ProcessableJob } from '../zctrl-results.consumer';
import { zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

const { counterAdd, histogramRecord } = vi.hoisted(() => ({ counterAdd: vi.fn(), histogramRecord: vi.fn() }));
vi.mock('@repo/telemetry', () => ({
  getTelemetryMeter: () => ({
    createCounter: (name: string) => ({
      add: (value: number, attributes?: Record<string, unknown>) => counterAdd(name, value, attributes),
    }),
    createHistogram: (name: string) => ({
      record: (value: number, attributes?: Record<string, unknown>) => histogramRecord(name, value, attributes),
    }),
    createObservableGauge: () => ({ addCallback: vi.fn(), removeCallback: vi.fn() }),
  }),
  getBullMqTelemetry: () => undefined,
}));

const ZONE = '00000000-0000-0000-0000-111111111111';
const DEVICE = '550e8400-e29b-41d4-a716-446655440042';

class TestableConsumer extends ZctrlResultsConsumer {
  invoke(job: ProcessableJob): Promise<void> {
    return this.processResult(job);
  }
}

function makeStepFailed(overrides: Record<string, unknown> = {}): ProcessableJob {
  return {
    id: 'r1',
    name: 'job.result',
    data: {
      plan_id: 'plan-1',
      step_name: 'deploy_os',
      status: 'failed',
      device_id: DEVICE,
      zone_prefix: ZONE,
      event_type: 'job_failed',
      action_type: 'provision',
      error: { message: 'boom' },
      timestamp: 1,
      ...overrides,
    },
  };
}

function makeJobCompleted(overrides: Record<string, unknown> = {}): ProcessableJob {
  return {
    id: 'c1',
    name: 'job.completed',
    data: {
      plan_id: 'plan-1',
      device_id: DEVICE,
      zone_prefix: ZONE,
      saga_name: 'provision',
      status: 'complete',
      timestamp: 1,
      ...overrides,
    },
  };
}

function lifecycleTransitionAdds() {
  return counterAdd.mock.calls.filter(([name, value]) => name === 'brokkr.device_lifecycle.transitions' && value === 1);
}

describe('ZctrlResultsConsumer — terminal-failure gate and recovered-saga rescue', () => {
  let consumer: TestableConsumer;
  let deviceFindUnique: Mock;
  let deviceUpdate: Mock;
  let jobFindUnique: Mock;
  let lifecycleJobFindUnique: Mock;
  let serverFindUnique: Mock;
  let serverUpdateMany: Mock;
  let serverCreateMany: Mock;
  let applyJobCompleted: Mock;
  let teeEnabledWrites: () => unknown[][];
  let qualifyOrchestration: {
    isQualifyDevice: Mock;
    handleQualifyFailure: Mock;
    setPhoneHomeRunning: Mock;
    handleQualifyDeprovisionComplete: Mock;
  };
  let logger: { log: Mock; warn: Mock; error: Mock; debug: Mock; verbose: Mock; setContext: Mock };

  beforeEach(async () => {
    counterAdd.mockClear();
    histogramRecord.mockClear();
    deviceFindUnique = vi.fn().mockResolvedValue({ id: DEVICE, zoneId: ZONE, lastJobId: null });
    deviceUpdate = vi.fn().mockResolvedValue({});
    jobFindUnique = vi.fn().mockResolvedValue(null);
    lifecycleJobFindUnique = vi.fn().mockResolvedValue(null);
    serverFindUnique = vi.fn().mockResolvedValue(null);
    serverUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    serverCreateMany = vi.fn().mockResolvedValue({ count: 0 });
    applyJobCompleted = vi.fn().mockResolvedValue(false);
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(null);
    teeEnabledWrites = () =>
      serverUpdateMany.mock.calls.filter((call) => {
        const first: unknown = call[0];
        return isRecord(first) && isRecord(first.data) && 'teeEnabled' in first.data;
      });

    qualifyOrchestration = {
      isQualifyDevice: vi.fn().mockResolvedValue(false),
      handleQualifyFailure: vi.fn(),
      setPhoneHomeRunning: vi.fn().mockResolvedValue(true),
      handleQualifyDeprovisionComplete: vi.fn(),
    };
    logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      verbose: vi.fn(),
      setContext: vi.fn().mockReturnThis(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
        zctrlQueueServiceProvider(),
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: JobLogWriterService, useValue: { write: vi.fn() } },
        {
          provide: SealedEnvelopeService,
          useValue: { isZoneEnrolled: vi.fn().mockResolvedValue(false), openZctrlToHub: vi.fn() },
        },
        {
          provide: PrismaClient,
          useValue: {
            device: { findUnique: deviceFindUnique, update: deviceUpdate },
            job: { findUnique: jobFindUnique, updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
            lifecycleJob: { findUnique: lifecycleJobFindUnique },
            server: {
              findUnique: serverFindUnique,
              updateMany: serverUpdateMany,
              createMany: serverCreateMany,
            },
          },
        },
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
        { provide: QualifyOrchestrationService, useValue: qualifyOrchestration },
        { provide: RenderRequestDispatcher, useValue: { dispatch: vi.fn() } },
        {
          provide: DeviceTokensService,
          useValue: { revokeHydraOsLiveTokensForDevice: vi.fn().mockResolvedValue(undefined) },
        },
        { provide: RedisPubSubService, useValue: { publish: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: LifecycleInboundService,
          useValue: {
            applyStepResult: vi.fn().mockResolvedValue(false),
            applyJobCompleted,
            applyPhoneHome: vi.fn(),
          },
        },
        { provide: DeviceRecordPublisher, useValue: { writeForDevice: vi.fn().mockResolvedValue({ written: true }) } },
        { provide: DeviceSecretAuditService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
        { provide: 'LoggerServiceZctrlResultsConsumer', useValue: logger },
      ],
    }).compile();

    consumer = module.get(ZctrlResultsConsumer);
    counterAdd.mockClear();
  });

  afterEach(() => vi.restoreAllMocks());

  it('does not write a failed lifecycle status for a retryable provision step failure', async () => {
    await consumer.invoke(makeStepFailed({ step_name: 'deploy_os' }));

    expect(serverCreateMany).not.toHaveBeenCalled();
    expect(serverUpdateMany).not.toHaveBeenCalled();
    expect(lifecycleTransitionAdds()).toHaveLength(0);
  });

  it('writes failed with source saga_result on a provision plan-level failure', async () => {
    jobFindUnique.mockResolvedValue({ deviceId: DEVICE });

    await consumer.invoke(makeStepFailed({ step_name: SAGA_PLAN_STEP_NAME }));

    expect(serverUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.FAILED } }),
    );
    expect(counterAdd).toHaveBeenCalledWith('brokkr.device_lifecycle.transitions', 1, {
      to_status: ServerLifecycleStatus.FAILED,
      source: 'saga_result',
    });
  });

  it('leaves a device that recovered from a step failure untouched through completion', async () => {
    serverFindUnique.mockResolvedValue({ lifecycleStatus: ServerLifecycleStatus.PROVISIONING });

    await consumer.invoke(makeStepFailed({ step_name: 'deploy_os' }));
    await consumer.invoke(makeJobCompleted());

    expect(serverCreateMany).not.toHaveBeenCalled();
    expect(serverUpdateMany).not.toHaveBeenCalled();
    expect(lifecycleTransitionAdds()).toHaveLength(0);
  });

  it('rescues a FAILED device back to provisioning on provision completion and writes no teeEnabled', async () => {
    jobFindUnique.mockResolvedValue({ deviceId: DEVICE });
    serverFindUnique.mockResolvedValue({ lifecycleStatus: ServerLifecycleStatus.FAILED });
    lifecycleJobFindUnique.mockResolvedValue({
      createdAt: new Date('2026-09-17T10:00:00Z'),
      payload: { operatingSystemSlug: 'ubuntu-noble-vanilla', tee: true, customizations: null },
    });

    await consumer.invoke(makeJobCompleted());

    expect(serverUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING } }),
    );
    expect(counterAdd).toHaveBeenCalledWith('brokkr.device_lifecycle.transitions', 1, {
      to_status: ServerLifecycleStatus.PROVISIONING,
      source: 'saga_completed',
    });
    expect(teeEnabledWrites()).toEqual([]);
  });

  describe('provision complete — qualify phone-home wait', () => {
    it('logs the phone-home wait for a qualify device whose wait opened', async () => {
      qualifyOrchestration.isQualifyDevice.mockResolvedValue(true);

      await consumer.invoke(makeJobCompleted());

      expect(qualifyOrchestration.setPhoneHomeRunning).toHaveBeenCalledWith(DEVICE, 'plan-1');
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('awaiting phone-home'), 'plan-1');
    });

    it('logs that the phone_home step is already recorded when the wait did not open', async () => {
      qualifyOrchestration.isQualifyDevice.mockResolvedValue(true);
      qualifyOrchestration.setPhoneHomeRunning.mockResolvedValue(false);

      await consumer.invoke(makeJobCompleted());

      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('phone_home step already recorded'), 'plan-1');
      expect(logger.log).not.toHaveBeenCalledWith(expect.stringContaining('awaiting phone-home'), expect.anything());
    });
  });

  it('rescues a FAILED device back to provisioning even when the lifecycle engine handled the completion', async () => {
    jobFindUnique.mockResolvedValue({ deviceId: DEVICE });
    applyJobCompleted.mockResolvedValue(true);
    serverFindUnique.mockResolvedValue({ lifecycleStatus: ServerLifecycleStatus.FAILED });
    lifecycleJobFindUnique.mockResolvedValue({
      payload: { operatingSystemSlug: 'ubuntu-noble-vanilla', tee: false, customizations: null },
    });

    await consumer.invoke(makeJobCompleted());

    expect(serverUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING } }),
    );
    expect(counterAdd).toHaveBeenCalledWith('brokkr.device_lifecycle.transitions', 1, {
      to_status: ServerLifecycleStatus.PROVISIONING,
      source: 'saga_completed',
    });
  });

  it('rescues a FAILED device to inventory on deprovision completion even when the lifecycle engine handled the completion', async () => {
    jobFindUnique.mockResolvedValue({ deviceId: DEVICE });
    applyJobCompleted.mockResolvedValue(true);
    serverFindUnique.mockResolvedValue({ lifecycleStatus: ServerLifecycleStatus.FAILED });

    await consumer.invoke(makeJobCompleted({ saga_name: 'deprovision' }));

    expect(serverUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.INVENTORY } }),
    );
    expect(counterAdd).toHaveBeenCalledWith('brokkr.device_lifecycle.transitions', 1, {
      to_status: ServerLifecycleStatus.INVENTORY,
      source: 'saga_completed',
    });
  });

  it('leaves a non-FAILED device untouched on deprovision completion when the lifecycle engine handled it', async () => {
    applyJobCompleted.mockResolvedValue(true);
    serverFindUnique.mockResolvedValue({ lifecycleStatus: ServerLifecycleStatus.DEPROVISIONING });

    await consumer.invoke(makeJobCompleted({ saga_name: 'deprovision' }));

    expect(serverCreateMany).not.toHaveBeenCalled();
    expect(serverUpdateMany).not.toHaveBeenCalled();
    expect(lifecycleTransitionAdds()).toHaveLength(0);
  });

  it('writes inventory on deprovision completion when the lifecycle engine did not handle it', async () => {
    jobFindUnique.mockResolvedValue({ deviceId: DEVICE });
    serverFindUnique.mockResolvedValue({ lifecycleStatus: ServerLifecycleStatus.DEPROVISIONING });

    await consumer.invoke(makeJobCompleted({ saga_name: 'deprovision' }));

    expect(serverUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.INVENTORY } }),
    );
  });

  it('writes failed on a deprovision plan-level failure', async () => {
    jobFindUnique.mockResolvedValue({ deviceId: DEVICE });

    await consumer.invoke(makeStepFailed({ step_name: SAGA_PLAN_STEP_NAME, action_type: 'deprovision' }));

    expect(serverUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.FAILED } }),
    );
    expect(counterAdd).toHaveBeenCalledWith('brokkr.device_lifecycle.transitions', 1, {
      to_status: ServerLifecycleStatus.FAILED,
      source: 'saga_result',
    });
  });

  it('does not write a failed lifecycle status for a retryable commission step failure', async () => {
    await consumer.invoke(makeStepFailed({ step_name: 'some_step', action_type: 'commission' }));

    expect(serverCreateMany).not.toHaveBeenCalled();
    expect(serverUpdateMany).not.toHaveBeenCalled();
    expect(lifecycleTransitionAdds()).toHaveLength(0);
  });

  it('writes failed on a commission plan-level failure', async () => {
    jobFindUnique.mockResolvedValue({ deviceId: DEVICE });

    await consumer.invoke(makeStepFailed({ step_name: SAGA_PLAN_STEP_NAME, action_type: 'commission' }));

    expect(serverUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.FAILED } }),
    );
    expect(counterAdd).toHaveBeenCalledWith('brokkr.device_lifecycle.transitions', 1, {
      to_status: ServerLifecycleStatus.FAILED,
      source: 'saga_result',
    });
  });
});
