import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, ServerPowerStatus } from '@repo/database';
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
import type { ProcessableJob } from '../zctrl-results.consumer';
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

const duplicateRun = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target: ['deviceId', 'jobId'] },
  });

const processedOutcome = (): unknown =>
  counterAdd.mock.calls.find(([name]) => name === 'brokkr.bridge_results.processed')?.[2]?.outcome;

const healthJob = (data: Record<string, unknown> = {}): ProcessableJob => ({
  id: 'health-run-1',
  name: 'device_health',
  data: { job_id: 'health-run-1', device_id: DEVICE_UUID, zone_prefix: '1-1-1', powered_on: true, ...data },
});

// A redelivered health run adds no second row or event but still applies power status; other write errors soft-fail.
describe('ZctrlResultsConsumer — device health run dedup', () => {
  let consumer: TestableConsumer;
  let prisma: {
    device: { update: Mock; findUnique: Mock };
    server: { updateMany: Mock; createMany: Mock };
    job: { findUnique: Mock };
    lifecycleJob: { findUnique: Mock };
    operatingSystem: { findUnique: Mock };
    deviceHealthCheck: { create: Mock };
    deployment: { findFirst: Mock };
  };
  let publish: Mock;
  let applyJobCompleted: Mock;

  beforeEach(async () => {
    publish = vi.fn().mockResolvedValue(undefined);
    applyJobCompleted = vi.fn().mockResolvedValue(false);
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
    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(null);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        zctrlQueueServiceProvider(),
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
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
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    consumer = module.get(TestableConsumer);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    counterAdd.mockClear();
  });

  it('records the health check run id on the row', async () => {
    await consumer.invoke(healthJob());

    expect(prisma.deviceHealthCheck.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ deviceId: DEVICE_UUID, jobId: 'health-run-1' }) }),
    );
  });

  it('acks a redelivered run without publishing an event but still applies the power status', async () => {
    prisma.deviceHealthCheck.create.mockRejectedValue(duplicateRun());

    await expect(consumer.invoke(healthJob({ powered_on: false }))).resolves.toBeUndefined();

    expect(publish).not.toHaveBeenCalled();
    expect(prisma.server.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.server.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { powerStatus: ServerPowerStatus.Off } }),
    );
    expect(processedOutcome()).toBe('ok');
  });

  it('publishes the event and writes power status for a first delivery', async () => {
    prisma.deviceHealthCheck.create.mockResolvedValue({ id: 'row-1', testedAt: new Date('2026-12-22T00:00:00Z') });

    await consumer.invoke(healthJob());

    expect(publish).toHaveBeenCalledTimes(1);
    expect(prisma.server.updateMany).toHaveBeenCalledTimes(1);
  });

  it('keeps the soft-fail path for any other write error', async () => {
    prisma.deviceHealthCheck.create.mockRejectedValue(new Error('connection reset'));

    await expect(consumer.invoke(healthJob())).resolves.toBeUndefined();

    expect(publish).not.toHaveBeenCalled();
    expect(prisma.server.updateMany).not.toHaveBeenCalled();
    expect(processedOutcome()).toBe('error');
  });

  it('keeps the soft-fail path for a Prisma error that is not a unique violation', async () => {
    prisma.deviceHealthCheck.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Foreign key failed', { code: 'P2003', clientVersion: 'test' }),
    );

    await expect(consumer.invoke(healthJob())).resolves.toBeUndefined();

    expect(publish).not.toHaveBeenCalled();
    expect(processedOutcome()).toBe('error');
  });
});
