// proves processZoneResult binds a result to its queue source and that sources attach and detach without edits
// to the consumer. Built on the consumer test module with bullmq and the telemetry meter replaced by recorders.
import { Test, TestingModule } from '@nestjs/testing';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { REDIS_CLIENT, REDIS_CONFIG } from 'src/common/redis';
import { SealedEnvelopeService } from 'src/crypto/sealed-envelope.service';
import { SealOpenError } from 'src/crypto/sealed-envelope.types';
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
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { RESULTS_QUEUE_NAME } from '../../constants/queue.constants';
import { SHARED_RESULTS_SOURCE } from '../results-queue-sources';
import { ZctrlQueueService } from '../zctrl-queue.service';
import { ZctrlResultsConsumer, type ProcessableJob } from '../zctrl-results.consumer';
import { TestableConsumer } from './zctrl-results-test-helpers';

type CounterAdd = { name: string; value: number; attrs: unknown };
type Recorded = { name: string; opts: { prefix: string }; close: () => Promise<void> };

const counterAdds = vi.hoisted((): CounterAdd[] => []);
const bullmq = vi.hoisted((): { workers: Recorded[]; queues: Recorded[] } => ({ workers: [], queues: [] }));

vi.mock('@repo/telemetry', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@repo/telemetry')>();
  return {
    ...actual,
    getTelemetryMeter: () => ({
      createCounter: (name: string) => ({
        add: (value: number, attrs: unknown) => counterAdds.push({ name, value, attrs }),
      }),
      createHistogram: () => ({ record: vi.fn() }),
      createUpDownCounter: () => ({ add: vi.fn() }),
      createObservableGauge: () => ({ addCallback: vi.fn() }),
    }),
  };
});

vi.mock('bullmq', () => ({
  Worker: class {
    close = vi.fn().mockResolvedValue(undefined);
    on = vi.fn();
    constructor(name: string, _processor: unknown, opts: { prefix: string }) {
      bullmq.workers.push({ name, opts, close: this.close });
    }
  },
  Queue: class {
    close = vi.fn().mockResolvedValue(undefined);
    constructor(name: string, opts: { prefix: string }) {
      bullmq.queues.push({ name, opts, close: this.close });
    }
  },
}));

const ZONE_A = '00000000-0000-0000-0000-00000000000a';
const ZONE_B = '00000000-0000-0000-0000-00000000000b';
const REQUEST_ID = '11111111-1111-1111-1111-111111111111';

const renderRequest = (zone: string) => ({
  request_id: REQUEST_ID,
  zone_id: zone,
  bridge_id: 'bridge-a',
  domain: 'netplan',
});

const ZONE_A_SOURCE = { zoneId: ZONE_A, queueName: RESULTS_QUEUE_NAME };

describe('ZctrlResultsConsumer — queue sources', () => {
  let consumer: TestableConsumer;
  let dispatch: Mock;
  let isZoneEnrolled: Mock;
  let redisGet: Mock;
  let openZctrlToHub: Mock;
  let trackQueueJobsSource: Mock;
  let untrackQueueJobsSource: Mock;

  const rejections = () => counterAdds.filter((add) => add.name === 'brokkr.bridge_results.rejected');

  beforeEach(async () => {
    counterAdds.length = 0;
    bullmq.workers.length = 0;
    bullmq.queues.length = 0;
    dispatch = vi.fn().mockResolvedValue(undefined);
    isZoneEnrolled = vi.fn().mockResolvedValue(false);
    openZctrlToHub = vi.fn();
    redisGet = vi.fn();
    trackQueueJobsSource = vi.fn();
    untrackQueueJobsSource = vi.fn();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ZctrlQueueService, useValue: { trackQueueJobsSource, untrackQueueJobsSource } },
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
        { provide: JobLogWriterService, useValue: { write: vi.fn() } },
        { provide: SealedEnvelopeService, useValue: { isZoneEnrolled, openZctrlToHub } },
        { provide: PrismaClient, useValue: { device: { update: vi.fn(), findUnique: vi.fn() }, job: { findUnique: vi.fn() } } },
        {
          provide: REDIS_CONFIG,
          useValue: { host: 'localhost', port: 6379, password: '', tls: false, url: '', username: '' },
        },
        { provide: REDIS_CLIENT, useValue: { set: vi.fn(), get: redisGet, del: vi.fn() } },
        { provide: ZoneCryptoConfig, useValue: { privateKey: null } },
        { provide: DiscoveryIngressService, useValue: { handleDiscoveryComplete: vi.fn() } },
        { provide: ZctrlNetworkScanService, useValue: { storeScanResult: vi.fn() } },
        { provide: DeviceTestRunsService, useValue: { update: vi.fn() } },
        { provide: SanitizationReportService, useValue: { createFromStepResult: vi.fn() } },
        { provide: QualifyOrchestrationService, useValue: { isQualifyDevice: vi.fn(), handleQualifyFailure: vi.fn() } },
        { provide: RenderRequestDispatcher, useValue: { dispatch } },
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

    consumer = module.get(ZctrlResultsConsumer);
  });

  const plaintextJob = (zone: string): ProcessableJob => ({
    id: 'r1',
    name: 'render.request',
    data: renderRequest(zone),
  });
  const sealedJob = (): ProcessableJob => ({ id: 's1', name: 'render.request', data: { envelope_v: 1 } });
  const sealedBody = (bodyZone: string, senderZone: string) =>
    openZctrlToHub.mockResolvedValue({
      plaintext: Buffer.from(JSON.stringify(renderRequest(bodyZone))),
      zoneId: senderZone,
    });

  it('dispatches a plaintext result of an unenrolled zone from the shared source', async () => {
    await consumer.processZoneResult(plaintextJob(ZONE_A), SHARED_RESULTS_SOURCE);

    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('dispatches a plaintext result whose zone is the zone of its source', async () => {
    await consumer.processZoneResult(plaintextJob(ZONE_A), ZONE_A_SOURCE);

    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('acks a plaintext result of another zone and counts a zone_correlation rejection', async () => {
    await expect(consumer.processZoneResult(plaintextJob(ZONE_B), ZONE_A_SOURCE)).resolves.toBeUndefined();

    expect(dispatch).not.toHaveBeenCalled();
    expect(rejections()).toEqual([
      { name: 'brokkr.bridge_results.rejected', value: 1, attrs: { reason: 'zone_correlation' } },
    ]);
  });

  it('dispatches a sealed result whose authenticated sender is the zone of its source', async () => {
    sealedBody(ZONE_A, ZONE_A);

    await consumer.processZoneResult(sealedJob(), ZONE_A_SOURCE);

    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('acks a sealed result whose authenticated sender is another zone and counts a zone_correlation rejection', async () => {
    sealedBody(ZONE_B, ZONE_B);

    await expect(consumer.processZoneResult(sealedJob(), ZONE_A_SOURCE)).resolves.toBeUndefined();

    expect(dispatch).not.toHaveBeenCalled();
    expect(rejections().map((add) => add.attrs)).toEqual([{ reason: 'zone_correlation' }]);
  });

  it('dispatches a sealed result of the shared source from any zone', async () => {
    sealedBody(ZONE_B, ZONE_B);

    await consumer.processZoneResult(sealedJob(), SHARED_RESULTS_SOURCE);

    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('refuses to attach a source twice under one label', () => {
    consumer.attachSource(SHARED_RESULTS_SOURCE);

    expect(() => consumer.attachSource(SHARED_RESULTS_SOURCE)).toThrow(
      `results source already attached: ${SHARED_RESULTS_SOURCE.label}`,
    );
  });

  it('closes the worker and the count queue of a detached source and untracks its gauge', async () => {
    consumer.attachSource(SHARED_RESULTS_SOURCE);
    expect(trackQueueJobsSource).toHaveBeenCalledWith(SHARED_RESULTS_SOURCE.label, expect.anything(), expect.any(Function));

    await consumer.detachSource(SHARED_RESULTS_SOURCE.label);

    expect(bullmq.workers[0]?.close).toHaveBeenCalledTimes(1);
    expect(bullmq.queues[0]?.close).toHaveBeenCalledTimes(1);
    expect(untrackQueueJobsSource).toHaveBeenCalledWith(SHARED_RESULTS_SOURCE.label);
    expect(() => consumer.attachSource(SHARED_RESULTS_SOURCE)).not.toThrow();
  });

  it('starts one worker for the shared source on bootstrap and closes it on destroy', async () => {
    consumer.onApplicationBootstrap();

    expect(bullmq.workers).toHaveLength(1);
    expect(bullmq.workers[0]).toMatchObject({ name: RESULTS_QUEUE_NAME, opts: { prefix: SHARED_RESULTS_SOURCE.prefix } });

    await consumer.onModuleDestroy();

    expect(bullmq.workers[0]?.close).toHaveBeenCalledTimes(1);
    expect(bullmq.queues[0]?.close).toHaveBeenCalledTimes(1);
  });

  it('opens a sealed result against the queue name of its source', async () => {
    sealedBody(ZONE_A, ZONE_A);

    await consumer.processZoneResult(sealedJob(), { zoneId: ZONE_A, queueName: 'results-zone-a' });

    expect(openZctrlToHub).toHaveBeenCalledWith(expect.anything(), { queueName: 'results-zone-a' });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('rethrows and counts a routing mismatch for a result sealed for another queue name', async () => {
    openZctrlToHub.mockRejectedValue(new SealOpenError('AAD queue_name mismatch', { reason: 'routing_mismatch' }));

    await expect(
      consumer.processZoneResult(sealedJob(), { zoneId: ZONE_A, queueName: 'results-zone-a' }),
    ).rejects.toBeInstanceOf(SealOpenError);

    expect(dispatch).not.toHaveBeenCalled();
    expect(rejections().map((add) => add.attrs)).toEqual([{ reason: 'routing_mismatch' }]);
  });

  it('opens a sealed result_ref blob against the queue name of its source', async () => {
    const queueName = 'results-zone-a';
    const stepResult = { zone_prefix: ZONE_A, result_ref: 'ref-1' };
    openZctrlToHub
      .mockResolvedValueOnce({ plaintext: Buffer.from(JSON.stringify(stepResult)), zoneId: ZONE_A })
      .mockResolvedValueOnce({ plaintext: Buffer.from(JSON.stringify({ result: {} })), zoneId: ZONE_A });
    redisGet.mockResolvedValue(JSON.stringify({ envelope_v: 1 }));
    isZoneEnrolled.mockResolvedValue(true);
    const job: ProcessableJob = { id: 'j1', name: 'job.result', data: { envelope_v: 1 } };

    await consumer.processZoneResult(job, { zoneId: ZONE_A, queueName });

    expect(openZctrlToHub).toHaveBeenCalledTimes(2);
    expect(openZctrlToHub).toHaveBeenNthCalledWith(2, { envelope_v: 1 }, { queueName });
  });
});
