// Proves deploy_os complete clears the deployment's rescue layer, or warns when no deployment is open.
// The publisher keeps its real prototype so the republish path runs against a stubbed writeForDevice.
import { Test, TestingModule } from '@nestjs/testing';
import { DeviceTelemetrySync, LifecycleJobRecord } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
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
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlCommissioningService } from '../../lifecycle/commissioning.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlResultsConsumer } from '../zctrl-results.consumer';
import { provisionJob, TestableConsumer, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440077';
const PLAN_ID = 'plan-rescue-1';

function deployOsCompleteJob() {
  return {
    name: 'job.result',
    data: {
      plan_id: PLAN_ID,
      step_name: 'deploy_os',
      status: 'complete',
      device_id: DEVICE_UUID,
      zone_prefix: '1-1-1',
      event_type: 'stage_changed',
      action_type: 'provision',
      result: null,
      error: null,
      attempt: 0,
      metadata: null,
      timestamp: Date.now(),
    },
  };
}

describe('ZctrlResultsConsumer — deploy_os complete rescue-os clear', () => {
  let consumer: TestableConsumer;
  let prisma: {
    device: { update: Mock; findUnique: Mock };
    server: { updateMany: Mock };
    job: { findUnique: Mock };
    deployment: { findFirst: Mock; update: Mock };
  };
  let writeForDevice: Mock;
  let logger: { log: Mock; warn: Mock; error: Mock; debug: Mock; verbose: Mock; setContext: Mock };

  beforeEach(async () => {
    prisma = {
      device: {
        update: vi.fn().mockResolvedValue({}),
        findUnique: vi.fn().mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1' }),
      },
      server: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
      job: { findUnique: vi.fn().mockResolvedValue({ deviceId: DEVICE_UUID }) },
      deployment: { findFirst: vi.fn(), update: vi.fn().mockResolvedValue({}) },
    };
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(provisionJob(PLAN_ID, DEVICE_UUID));
    writeForDevice = vi.fn().mockResolvedValue({ written: true });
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
        { provide: JobLogWriterService, useValue: { write: vi.fn() } },
        {
          provide: SealedEnvelopeService,
          useValue: { isZoneEnrolled: vi.fn().mockResolvedValue(false), openBridgeToHub: vi.fn() },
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
          useValue: {
            isQualifyDevice: vi.fn().mockResolvedValue(false),
            handleQualifyFailure: vi.fn(),
            setPhoneHomeRunning: vi.fn().mockResolvedValue(true),
            handleQualifyDeprovisionComplete: vi.fn(),
          },
        },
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
            applyJobCompleted: vi.fn().mockResolvedValue(false),
            applyPhoneHome: vi.fn(),
          },
        },
        {
          provide: DeviceRecordPublisher,
          useValue: Object.assign(Object.create(DeviceRecordPublisher.prototype), { writeForDevice }),
        },
        { provide: DeviceSecretAuditService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: 'LoggerServiceZctrlResultsConsumer', useValue: logger },
        zctrlQueueServiceProvider(),
      ],
    }).compile();

    consumer = module.get(ZctrlResultsConsumer);
  });

  afterEach(() => vi.restoreAllMocks());

  it('clears the open deployment rescue layer so the post-deploy boot leaves Hydra OS Live', async () => {
    prisma.deployment.findFirst.mockResolvedValue({ id: 'deployment-1' });

    await consumer.invoke(deployOsCompleteJob());

    expect(prisma.deployment.update).toHaveBeenCalledWith({
      where: { id: 'deployment-1' },
      data: { rescueLayerId: null },
    });
    expect(writeForDevice).toHaveBeenCalledWith(DEVICE_UUID, { requestId: PLAN_ID });
    expect(logger.warn).not.toHaveBeenCalledWith(expect.stringMatching(/no active deployment/i), expect.anything());
  });

  it('warns when no deployment is open and still republishes the device record', async () => {
    prisma.deployment.findFirst.mockResolvedValue(null);

    await consumer.invoke(deployOsCompleteJob());

    expect(prisma.deployment.update).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/no active deployment/i), PLAN_ID);
    expect(writeForDevice).toHaveBeenCalledWith(DEVICE_UUID, { requestId: PLAN_ID });
  });
});
