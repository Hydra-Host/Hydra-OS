// proves deploy_os complete releases the rescue OS and republishes the device record,
// and does not promote the deployment OS token.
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
import { TestableConsumer, zctrlQueueServiceProvider, stubCorrelationMode } from './zctrl-results-test-helpers';

const { counterAdd } = vi.hoisted(() => ({ counterAdd: vi.fn() }));
vi.mock('@repo/telemetry', () => ({
  getTelemetryMeter: () => ({
    createCounter: (name: string) => ({
      add: (value: number, attributes?: Record<string, unknown>) => counterAdd(name, value, attributes),
    }),
    createHistogram: () => ({ record: vi.fn() }),
    createObservableGauge: () => ({ addCallback: vi.fn(), removeCallback: vi.fn() }),
  }),
  getBullMqTelemetry: () => undefined,
}));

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

describe('ZctrlResultsConsumer — deploy_os complete', () => {
  let consumer: TestableConsumer;
  let prisma: {
    device: { update: Mock; findUnique: Mock };
    job: { findUnique: Mock };
    deployment: { findFirst: Mock; update: Mock };
    operatingSystem: { findUnique: Mock };
  };
  let logger: { log: Mock; warn: Mock; error: Mock; debug: Mock; verbose: Mock; setContext: Mock };
  let publisher: { writeForDevice: Mock };
  let deviceTokens: { revokeHydraOsLiveTokensForDevice: Mock };

  async function buildConsumer(): Promise<void> {
    prisma = {
      device: {
        update: vi.fn().mockResolvedValue({}),
        findUnique: vi.fn().mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1' }),
      },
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

  function expectRescueOsReleasedAndRepublished() {
    expect(prisma.deployment.update).toHaveBeenCalledWith({
      where: { id: 'deployment-1' },
      data: { rescueLayerId: null },
    });
    expect(publisher.writeForDevice).toHaveBeenCalledWith(DEVICE_UUID, { requestId: PLAN_ID });
  }

  it('does not promote the deployment OS token on deploy_os complete', async () => {
    await consumer.invoke(deployOsCompleteJob());

    expect(deviceTokens.revokeHydraOsLiveTokensForDevice).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
    expectRescueOsReleasedAndRepublished();
  });

  it('still releases rescue OS for an uncorrelated plan in observe mode', async () => {
    await buildConsumerIn('observe');
    counterAdd.mockClear();
    prisma.job.findUnique.mockResolvedValue(null);

    await consumer.invoke(deployOsCompleteJob());

    const observedAdds = counterAdd.mock.calls.filter(
      (call) => call[0] === 'brokkr.bridge_results.rejected' && call[2]?.reason === 'uncorrelated_plan_observed',
    );
    expect(observedAdds).toEqual([['brokkr.bridge_results.rejected', 1, { reason: 'uncorrelated_plan_observed' }]]);
    expect(logger.warn.mock.calls.filter(([message]) => String(message).includes('WOULD REFUSE'))).toHaveLength(1);

    expectRescueOsReleasedAndRepublished();
  });

  it('refuses an uncorrelated plan in enforce mode without releasing rescue OS', async () => {
    await buildConsumerIn('enforce');
    prisma.job.findUnique.mockResolvedValue(null);

    await consumer.invoke(deployOsCompleteJob());

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('refusing result for device'),
      undefined,
      PLAN_ID,
    );
    expect(prisma.deployment.update).not.toHaveBeenCalled();
    expect(publisher.writeForDevice).not.toHaveBeenCalled();
  });
});
