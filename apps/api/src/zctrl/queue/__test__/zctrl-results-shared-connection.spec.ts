// proves every results queue source of a hub process shares one redis connection and that shutdown and detach close
// each source fully. Built on the consumer test module with bullmq and ioredis replaced by recorders.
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
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { SHARED_RESULTS_SOURCE, type ResultsQueueSource } from '../results-queue-sources';
import { ZctrlQueueService } from '../zctrl-queue.service';
import { ZctrlResultsConsumer } from '../zctrl-results.consumer';
import { TestableConsumer } from './zctrl-results-test-helpers';

type Recorded = { connection: unknown };

const recorder = vi.hoisted(() => ({
  events: [] as string[],
  workers: [] as Recorded[],
  queues: [] as Recorded[],
  connections: [] as object[],
  queueCloseError: null as Error | null,
  workerClose: [] as Array<() => Promise<void>>,
}));

vi.mock('bullmq', () => ({
  Worker: class {
    close = vi.fn(async () => {
      recorder.events.push('worker.close');
    });
    on = vi.fn();
    constructor(_name: string, _processor: unknown, opts: { connection: unknown }) {
      recorder.workers.push({ connection: opts.connection });
      recorder.workerClose.push(this.close);
    }
  },
  Queue: class {
    close = vi.fn(async () => {
      recorder.events.push('queue.close');
      if (recorder.queueCloseError) throw recorder.queueCloseError;
    });
    constructor(_name: string, opts: { connection: unknown }) {
      recorder.queues.push({ connection: opts.connection });
    }
  },
}));

vi.mock('ioredis', () => {
  class Redis {
    status = 'ready';
    on = vi.fn();
    disconnect = vi.fn();
    quit = vi.fn(async () => {
      recorder.events.push('redis.quit');
    });
    constructor() {
      recorder.connections.push(this);
    }
  }
  return { Redis, default: Redis };
});

const zoneSource = (zoneId: string): ResultsQueueSource => ({
  label: `results:${zoneId}`,
  prefix: `${zoneId}:results`,
  queueName: SHARED_RESULTS_SOURCE.queueName,
  zoneId,
});

describe('ZctrlResultsConsumer — shared redis connection', () => {
  let consumer: ZctrlResultsConsumer;

  beforeEach(async () => {
    recorder.events.length = 0;
    recorder.workers.length = 0;
    recorder.queues.length = 0;
    recorder.connections.length = 0;
    recorder.workerClose.length = 0;
    recorder.queueCloseError = null;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        { provide: ZctrlQueueService, useValue: { trackQueueJobsSource: vi.fn(), untrackQueueJobsSource: vi.fn() } },
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
        { provide: JobLogWriterService, useValue: { write: vi.fn() } },
        { provide: SealedEnvelopeService, useValue: { isZoneEnrolled: vi.fn(), openZctrlToHub: vi.fn() } },
        { provide: PrismaClient, useValue: {} },
        { provide: REDIS_CONFIG, useValue: { host: 'localhost', port: 6379, maxRetriesPerRequest: null } },
        { provide: REDIS_CLIENT, useValue: {} },
        { provide: ZoneCryptoConfig, useValue: { privateKey: null } },
        { provide: DiscoveryIngressService, useValue: {} },
        { provide: ZctrlNetworkScanService, useValue: {} },
        { provide: DeviceTestRunsService, useValue: {} },
        { provide: SanitizationReportService, useValue: {} },
        { provide: QualifyOrchestrationService, useValue: {} },
        { provide: RenderRequestDispatcher, useValue: {} },
        { provide: DeviceTokensService, useValue: {} },
        { provide: RedisPubSubService, useValue: {} },
        { provide: LifecycleInboundService, useValue: {} },
        {
          provide: DeviceRecordPublisher,
          useValue: Object.create(DeviceRecordPublisher.prototype),
        },
        { provide: DeviceSecretAuditService, useValue: {} },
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

  it('gives the same connection instance to the workers and the count queues of every source', () => {
    consumer.attachSource(SHARED_RESULTS_SOURCE);
    consumer.attachSource(zoneSource('zone-a'));

    expect(recorder.connections).toHaveLength(1);
    const [shared] = recorder.connections;
    expect(recorder.workers.map((worker) => worker.connection)).toEqual([shared, shared]);
    expect(recorder.queues.map((queue) => queue.connection)).toEqual([shared, shared]);
  });

  it('closes every worker and queue before it quits the shared connection one time', async () => {
    consumer.attachSource(SHARED_RESULTS_SOURCE);
    consumer.attachSource(zoneSource('zone-a'));

    await consumer.onModuleDestroy();

    expect(recorder.events.filter((event) => event === 'redis.quit')).toHaveLength(1);
    expect(recorder.events.at(-1)).toBe('redis.quit');
    expect(recorder.events.filter((event) => event !== 'redis.quit')).toHaveLength(4);
  });

  it('still closes the worker of a detached source when its count queue fails to close', async () => {
    const failure = new Error('queue close failed');
    recorder.queueCloseError = failure;
    consumer.attachSource(zoneSource('zone-a'));

    await expect(consumer.detachSource('results:zone-a')).rejects.toBe(failure);

    expect(recorder.workerClose[0]).toHaveBeenCalledTimes(1);
    expect(() => consumer.attachSource(zoneSource('zone-a'))).not.toThrow();
  });

  it('quits the shared connection on destroy even when a source fails to close', async () => {
    recorder.queueCloseError = new Error('queue close failed');
    consumer.attachSource(zoneSource('zone-a'));

    await expect(consumer.onModuleDestroy()).resolves.toBeUndefined();

    expect(recorder.events).toContain('redis.quit');
  });
});
