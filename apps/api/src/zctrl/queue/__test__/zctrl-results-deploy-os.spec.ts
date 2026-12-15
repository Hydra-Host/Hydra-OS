// proves deploy_os complete promotes the plan's PENDING deployment OS token only for a correlated plan,
// swallows promotion failures, and always keeps the rescue-OS release and republish.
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
import { TestableConsumer, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440042';
const PLAN_ID = 'plan-deploy-1';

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

describe('ZctrlResultsConsumer — deployment OS token promotion on deploy_os complete', () => {
  let consumer: TestableConsumer;
  let prisma: {
    device: { update: Mock; findUnique: Mock };
    job: { findUnique: Mock };
    deployment: { findFirst: Mock; update: Mock };
    operatingSystem: { findUnique: Mock };
  };
  let logger: { log: Mock; warn: Mock; error: Mock; debug: Mock; verbose: Mock; setContext: Mock };
  let publisher: { writeForDevice: Mock };
  let deviceTokens: { promoteDeploymentOsTokenForJob: Mock; revokeHydraOsLiveTokensForDevice: Mock };

  beforeEach(async () => {
    prisma = {
      device: { update: vi.fn().mockResolvedValue({}), findUnique: vi.fn().mockResolvedValue({ id: DEVICE_UUID }) },
      job: { findUnique: vi.fn().mockResolvedValue({ deviceId: DEVICE_UUID }) },
      deployment: {
        findFirst: vi.fn().mockResolvedValue({ id: 'deployment-1' }),
        update: vi.fn().mockResolvedValue({}),
      },
      operatingSystem: { findUnique: vi.fn() },
    };
    logger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      verbose: vi.fn(),
      setContext: vi.fn().mockReturnThis(),
    };
    publisher = Object.assign(Object.create(DeviceRecordPublisher.prototype), {
      writeForDevice: vi.fn().mockResolvedValue({ written: true }),
    });
    deviceTokens = {
      promoteDeploymentOsTokenForJob: vi.fn().mockResolvedValue(true),
      revokeHydraOsLiveTokensForDevice: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(null);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TestableConsumer,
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
        { provide: DeviceTokensService, useValue: deviceTokens },
        { provide: RedisPubSubService, useValue: { publish: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: LifecycleInboundService,
          useValue: {
            applyStepResult: vi.fn().mockResolvedValue(false),
            applyJobCompleted: vi.fn().mockResolvedValue(false),
            applyPhoneHome: vi.fn(),
          },
        },
        { provide: DeviceRecordPublisher, useValue: publisher },
        { provide: DeviceSecretAuditService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
        { provide: 'LoggerServiceZctrlResultsConsumer', useValue: logger },
        zctrlQueueServiceProvider(),
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
      ],
    }).compile();

    consumer = module.get(TestableConsumer);
  });

  afterEach(() => vi.restoreAllMocks());

  function expectRescueOsReleasedAndRepublished() {
    expect(prisma.deployment.update).toHaveBeenCalledWith({
      where: { id: 'deployment-1' },
      data: { rescueLayerId: null },
    });
    expect(publisher.writeForDevice).toHaveBeenCalledWith(DEVICE_UUID, { requestId: PLAN_ID });
  }

  it("promotes the plan's deployment OS token", async () => {
    await consumer.invoke(deployOsCompleteJob());

    expect(deviceTokens.promoteDeploymentOsTokenForJob).toHaveBeenCalledWith(DEVICE_UUID, PLAN_ID);
    expectRescueOsReleasedAndRepublished();
  });

  it('does not promote for an uncorrelated plan, but still releases rescue OS', async () => {
    prisma.job.findUnique.mockResolvedValue(null);

    await consumer.invoke(deployOsCompleteJob());

    expect(deviceTokens.promoteDeploymentOsTokenForJob).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('refusing to promote the deployment OS token of device'),
      undefined,
      PLAN_ID,
    );
    expectRescueOsReleasedAndRepublished();
  });

  it('does not promote when the plan belongs to another device', async () => {
    prisma.job.findUnique.mockResolvedValue({ deviceId: 'other-device' });

    await consumer.invoke(deployOsCompleteJob());

    expect(deviceTokens.promoteDeploymentOsTokenForJob).not.toHaveBeenCalled();
  });

  it('logs and swallows a promotion failure', async () => {
    deviceTokens.promoteDeploymentOsTokenForJob.mockRejectedValue(new Error('db down'));

    await expect(consumer.invoke(deployOsCompleteJob())).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('db down'), undefined, PLAN_ID);
    expectRescueOsReleasedAndRepublished();
  });
});
