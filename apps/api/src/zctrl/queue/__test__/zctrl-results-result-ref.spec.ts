import { Test, TestingModule } from '@nestjs/testing';
import { DeviceTelemetrySync } from '@repo/lifecycle';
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
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlCommissioningService } from '../../lifecycle/commissioning.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlResultsConsumer, type ProcessableJob } from '../zctrl-results.consumer';
import { TestableConsumer, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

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
const REF_ID = 'a5b0f2fd-31cf-4a7e-9df2-6f95a1a86a11';
const REF_KEY = `1-1-1:results:work:data:${REF_ID}`;

function makeOffloadedTestRunJob(overrides: Record<string, unknown> = {}): ProcessableJob {
  return {
    id: 'r1',
    name: 'job.result',
    data: {
      plan_id: 'plan-1',
      step_name: 'gpu_validation_result',
      status: 'complete',
      device_id: DEVICE_UUID,
      zone_prefix: '1-1-1',
      event_type: 'stage_changed',
      action_type: 'gpu_validation',
      result: null,
      result_ref: REF_ID,
      error: null,
      attempt: 0,
      metadata: null,
      timestamp: Date.now(),
      ...overrides,
    },
  };
}

describe('ZctrlResultsConsumer — offloaded result_ref payloads', () => {
  let consumer: TestableConsumer;
  let redis: { get: Mock; set: Mock; del: Mock };
  let deviceTestRuns: { update: Mock };
  let sealedEnvelope: { isZoneEnrolled: Mock; openZctrlToHub: Mock };
  let processResult: (job: ProcessableJob) => Promise<void>;

  beforeEach(async () => {
    counterAdd.mockClear();
    redis = { get: vi.fn(), set: vi.fn(), del: vi.fn().mockResolvedValue(1) };
    deviceTestRuns = { update: vi.fn().mockResolvedValue({}) };
    sealedEnvelope = { isZoneEnrolled: vi.fn().mockResolvedValue(false), openZctrlToHub: vi.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
        zctrlQueueServiceProvider(),
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: JobLogWriterService, useValue: { write: vi.fn() } },
        { provide: SealedEnvelopeService, useValue: sealedEnvelope },
        {
          provide: PrismaClient,
          useValue: {
            device: { findUnique: vi.fn().mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1' }) },
            job: { findUnique: vi.fn().mockResolvedValue({ deviceId: DEVICE_UUID }) },
          },
        },
        {
          provide: REDIS_CONFIG,
          useValue: { host: 'localhost', port: 6379, password: '', tls: false, url: '', username: '' },
        },
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: ZoneCryptoConfig, useValue: { privateKey: null } },
        { provide: DiscoveryIngressService, useValue: { handleDiscoveryComplete: vi.fn() } },
        { provide: ZctrlNetworkScanService, useValue: { storeScanResult: vi.fn() } },
        { provide: DeviceTestRunsService, useValue: deviceTestRuns },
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
          useValue: { writeForDevice: vi.fn().mockResolvedValue({ written: true }) },
        },
        { provide: DeviceSecretAuditService, useValue: { record: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: 'LoggerServiceZctrlResultsConsumer',
          useValue: {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    consumer = module.get(ZctrlResultsConsumer);
    processResult = (job) => consumer.invoke(job);
  });

  it('hydrates the offloaded result, stores the test run, and deletes the key', async () => {
    redis.get.mockResolvedValue(
      JSON.stringify({
        result: { test_run_id: 'run-1', test_passed: true, data: { gpu_count: 8 } },
      }),
    );

    await processResult(makeOffloadedTestRunJob());

    expect(redis.get).toHaveBeenCalledWith(REF_KEY);
    expect(deviceTestRuns.update).toHaveBeenCalledWith(
      'run-1',
      expect.objectContaining({ testPassed: true, data: { gpu_count: 8 } }),
      DEVICE_UUID,
    );
    expect(redis.del).toHaveBeenCalledWith(REF_KEY);
  });

  it('processes without a result when the offloaded key is missing', async () => {
    redis.get.mockResolvedValue(null);

    await processResult(makeOffloadedTestRunJob());

    expect(deviceTestRuns.update).not.toHaveBeenCalled();
  });

  it('processes without a result when the offloaded blob is malformed', async () => {
    redis.get.mockResolvedValue('not-json');

    await processResult(makeOffloadedTestRunJob());

    expect(deviceTestRuns.update).not.toHaveBeenCalled();
  });

  it('does not delete the key when processing fails', async () => {
    redis.get.mockRejectedValue(new Error('redis down'));

    await expect(processResult(makeOffloadedTestRunJob())).rejects.toThrow('redis down');

    expect(redis.del).not.toHaveBeenCalled();
  });

  it('hydrates a sealed offloaded blob when the sender zone matches', async () => {
    redis.get.mockResolvedValue(JSON.stringify({ envelope_v: 1 }));
    sealedEnvelope.openZctrlToHub.mockResolvedValue({
      plaintext: Buffer.from(
        JSON.stringify({ result: { test_run_id: 'run-sealed', test_passed: true, data: { gpu_count: 8 } } }),
      ),
      zoneId: '1-1-1',
    });

    await processResult(makeOffloadedTestRunJob());

    expect(deviceTestRuns.update).toHaveBeenCalledWith(
      'run-sealed',
      expect.objectContaining({ testPassed: true }),
      DEVICE_UUID,
    );
    expect(redis.del).toHaveBeenCalledWith(REF_KEY);
  });

  it('rejects a sealed blob whose sender zone does not match the body zone', async () => {
    redis.get.mockResolvedValue(JSON.stringify({ envelope_v: 1 }));
    sealedEnvelope.openZctrlToHub.mockResolvedValue({
      plaintext: Buffer.from(JSON.stringify({ result: { test_run_id: 'run-x', test_passed: true, data: {} } })),
      zoneId: 'other-zone',
    });

    await processResult(makeOffloadedTestRunJob());

    expect(deviceTestRuns.update).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('rejects a plaintext outer envelope for an enrolled zone before reading the offloaded blob', async () => {
    redis.get.mockResolvedValue(JSON.stringify({ result: { test_run_id: 'run-y', test_passed: true, data: {} } }));
    sealedEnvelope.isZoneEnrolled.mockResolvedValue(true);

    await processResult(makeOffloadedTestRunJob());

    expect(redis.get).not.toHaveBeenCalled();
    expect(deviceTestRuns.update).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('rejects a plaintext offloaded blob for an enrolled zone even when the outer envelope is sealed', async () => {
    sealedEnvelope.openZctrlToHub.mockResolvedValueOnce({
      plaintext: Buffer.from(JSON.stringify(makeOffloadedTestRunJob().data)),
      zoneId: '1-1-1',
    });
    redis.get.mockResolvedValue(JSON.stringify({ result: { test_run_id: 'run-y', test_passed: true, data: {} } }));
    sealedEnvelope.isZoneEnrolled.mockResolvedValue(true);

    await expect(processResult({ id: 'r1', name: 'job.result', data: { envelope_v: 1 } })).resolves.toBeUndefined();

    expect(redis.get).toHaveBeenCalledWith(REF_KEY);
    expect(sealedEnvelope.openZctrlToHub).toHaveBeenCalledTimes(1);
    expect(sealedEnvelope.isZoneEnrolled).toHaveBeenCalledWith('1-1-1');
    expect(counterAdd).toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, {
      reason: 'plaintext_after_activation',
    });
    expect(deviceTestRuns.update).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });

  it('processes without a result when a sealed blob decrypts to invalid json', async () => {
    redis.get.mockResolvedValue(JSON.stringify({ envelope_v: 1 }));
    sealedEnvelope.openZctrlToHub.mockResolvedValue({
      plaintext: Buffer.from('not-json'),
      zoneId: '1-1-1',
    });

    await processResult(makeOffloadedTestRunJob());

    expect(deviceTestRuns.update).not.toHaveBeenCalled();
    expect(redis.del).toHaveBeenCalledWith(REF_KEY);
  });

  it('leaves inline results untouched and skips deletion when no ref is present', async () => {
    await processResult(
      makeOffloadedTestRunJob({
        result: { test_run_id: 'run-2', test_passed: false, data: {} },
        result_ref: null,
      }),
    );

    expect(redis.get).not.toHaveBeenCalled();
    expect(deviceTestRuns.update).toHaveBeenCalledWith(
      'run-2',
      expect.objectContaining({ testPassed: false }),
      DEVICE_UUID,
    );
    expect(redis.del).not.toHaveBeenCalled();
  });
});
