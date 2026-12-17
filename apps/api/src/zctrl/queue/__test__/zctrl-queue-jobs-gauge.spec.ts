// The hub's single brokkr.queue.jobs registration (zone queues + the tracked results inbox), collected from an
// in-memory meter that, like the OTel SDK, merges same-name instruments of one meter into one stream.
import { Test } from '@nestjs/testing';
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
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlQueueService } from '../zctrl-queue.service';
import { ZctrlResultsConsumer } from '../zctrl-results.consumer';

type Attributes = Record<string, string>;
type Observer = { observe(value: number, attributes?: Attributes): void };
type GaugeCallback = (observer: Observer) => Promise<void> | void;
interface Series {
  name: string;
  description: string;
  attributes: Attributes;
  value: number;
}

const { meter, jobCounts, reads } = vi.hoisted(() => {
  const reads: Array<{ queue: string; states: string[] }> = [];
  const streams = new Map<string, { descriptions: string[]; callbacks: Set<GaugeCallback> }>();
  const stream = (name: string, description: string) => {
    const existing = streams.get(name);
    if (existing) {
      existing.descriptions.push(description);
      return existing;
    }
    const created = { descriptions: [description], callbacks: new Set<GaugeCallback>() };
    streams.set(name, created);
    return created;
  };
  return {
    meter: {
      streams,
      createCounter: () => ({ add: () => undefined }),
      createHistogram: () => ({ record: () => undefined }),
      createObservableGauge: (name: string, options: { description: string }) => {
        const target = stream(name, options.description);
        return {
          addCallback: (callback: GaugeCallback) => void target.callbacks.add(callback),
          removeCallback: (callback: GaugeCallback) => void target.callbacks.delete(callback),
        };
      },
      async collect(): Promise<Series[]> {
        const series: Series[] = [];
        for (const [name, { descriptions, callbacks }] of streams) {
          const points = new Map<string, Series>();
          await Promise.all(
            [...callbacks].map((callback) =>
              callback({
                observe: (value, attributes = {}) => {
                  const key = JSON.stringify(Object.entries(attributes).sort());
                  if (points.has(key)) throw new Error(`${name} observed twice for ${key}`);
                  points.set(key, { name, description: descriptions[0] ?? '', attributes, value });
                },
              }),
            ),
          );
          series.push(...points.values());
        }
        return series;
      },
    },
    jobCounts: new Map<string, () => Promise<Record<string, number>>>(),
    reads,
  };
});

vi.mock('@repo/telemetry', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTelemetryMeter: () => meter,
}));
vi.mock('bullmq', () => ({
  Queue: class {
    private readonly key: string;
    constructor(name: string, options: { prefix: string }) {
      this.key = `${options.prefix}:${name}`;
    }
    getJobCounts(...states: string[]) {
      reads.push({ queue: this.key, states });
      const read = jobCounts.get(this.key);
      return read ? read() : Promise.resolve({});
    }
    close = vi.fn();
  },
  Worker: class {
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));

const DESCRIPTION = 'BullMQ job counts by queue and state';
const STATES = ['waiting', 'active', 'failed', 'delayed'];

const logger = (debug: Mock) => ({
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug,
  verbose: vi.fn(),
  setContext: vi.fn().mockReturnThis(),
});

const expected = (queue: string, values: number[]): Series[] =>
  STATES.map((state, index) => ({
    name: 'brokkr.queue.jobs',
    description: DESCRIPTION,
    attributes: { queue, state },
    value: values[index] ?? 0,
  }));

const sorted = (series: Series[]) =>
  [...series].sort((a, b) => JSON.stringify(a.attributes).localeCompare(JSON.stringify(b.attributes)));

describe('hub brokkr.queue.jobs gauge: zone queues and results inbox together', () => {
  let queueService: ZctrlQueueService;
  let consumer: ZctrlResultsConsumer;
  let queueDebug: Mock;
  let consumerDebug: Mock;

  beforeEach(async () => {
    meter.streams.clear();
    jobCounts.clear();
    reads.length = 0;
    queueDebug = vi.fn();
    consumerDebug = vi.fn();

    const module = await Test.createTestingModule({
      providers: [
        ZctrlResultsConsumer,
        ZctrlQueueService,
        { provide: JobLogWriterService, useValue: { write: vi.fn() } },
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: SealedEnvelopeService, useValue: {} },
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
        { provide: DeviceRecordPublisher, useValue: {} },
        { provide: DeviceSecretAuditService, useValue: {} },
        { provide: 'LoggerServiceZctrlQueueService', useValue: logger(queueDebug) },
        { provide: 'LoggerServiceZctrlResultsConsumer', useValue: logger(consumerDebug) },
      ],
    }).compile();

    queueService = module.get(ZctrlQueueService);
    consumer = module.get(ZctrlResultsConsumer);
    jobCounts.set('zone-a:lifecycle', async () => ({ waiting: 2, active: 1, failed: 0, delayed: 5 }));
    jobCounts.set('zone-b:lifecycle', async () => ({ waiting: 4 }));
    jobCounts.set('results:inbox', async () => ({ waiting: 3, active: 1, failed: 7, delayed: 0 }));
    queueService.getLifecycleQueue('zone-a');
    queueService.getLifecycleQueue('zone-b');
    queueService.getCollectionQueue('zone-a');
    consumer.onApplicationBootstrap();
  });

  it('reports exactly one series per zone queue, results inbox and job state, under one description', async () => {
    const series = await meter.collect();

    expect(sorted(series)).toEqual(
      sorted([
        ...expected('zone:zone-a', [2, 1, 0, 5]),
        ...expected('zone:zone-b', [4, 0, 0, 0]),
        ...expected('results:inbox', [3, 1, 7, 0]),
      ]),
    );
    expect(meter.streams.get('brokkr.queue.jobs')?.descriptions).toEqual([DESCRIPTION]);
    expect(meter.streams.get('brokkr.queue.jobs')?.callbacks.size).toBe(1);
    expect([...reads].sort((a, b) => a.queue.localeCompare(b.queue))).toEqual(
      ['results:inbox', 'zone-a:lifecycle', 'zone-b:lifecycle'].map((queue) => ({ queue, states: STATES })),
    );
  });

  it('keeps the results inbox and the other zone when one zone queue cannot be read', async () => {
    jobCounts.set('zone-a:lifecycle', () => Promise.reject(new Error('redis down')));

    const series = await meter.collect();

    expect(sorted(series)).toEqual(
      sorted([...expected('zone:zone-b', [4, 0, 0, 0]), ...expected('results:inbox', [3, 1, 7, 0])]),
    );
    expect(queueDebug).toHaveBeenCalledExactlyOnceWith(
      'queue.jobs gauge: failed to read counts for zone zone-a: redis down',
    );
    expect(consumerDebug).not.toHaveBeenCalled();
  });

  it('keeps the zone queues when the results inbox cannot be read', async () => {
    jobCounts.set('results:inbox', () => Promise.reject(new Error('redis down')));

    const series = await meter.collect();

    expect(sorted(series)).toEqual(
      sorted([...expected('zone:zone-a', [2, 1, 0, 5]), ...expected('zone:zone-b', [4, 0, 0, 0])]),
    );
    expect(consumerDebug).toHaveBeenCalledExactlyOnceWith(
      'queue.jobs gauge: failed to read results inbox counts: redis down',
    );
    expect(queueDebug).not.toHaveBeenCalled();
  });

  it('drops only the results inbox series when the results consumer is destroyed', async () => {
    await consumer.onModuleDestroy();

    expect(sorted(await meter.collect())).toEqual(
      sorted([...expected('zone:zone-a', [2, 1, 0, 5]), ...expected('zone:zone-b', [4, 0, 0, 0])]),
    );
  });

  it('drops only the zone series when the queue service is destroyed', async () => {
    await queueService.onModuleDestroy();

    expect(await meter.collect()).toEqual(expected('results:inbox', [3, 1, 7, 0]));
    expect(meter.streams.get('brokkr.queue.jobs')?.callbacks.size).toBe(1);
  });

  it('rejects a tracked source in the zone queue namespace and keeps the series unchanged', async () => {
    expect(() =>
      queueService.trackQueueJobsSource('zone:zone-a', { getJobCounts: async () => ({ waiting: 9 }) }, vi.fn()),
    ).toThrow('queue.jobs source label is reserved for zone queues: zone:zone-a');

    expect(sorted(await meter.collect())).toEqual(
      sorted([
        ...expected('zone:zone-a', [2, 1, 0, 5]),
        ...expected('zone:zone-b', [4, 0, 0, 0]),
        ...expected('results:inbox', [3, 1, 7, 0]),
      ]),
    );
  });

  it('releases the registration when the results consumer is destroyed after the queue service', async () => {
    await queueService.onModuleDestroy();
    await consumer.onModuleDestroy();

    expect(await meter.collect()).toEqual([]);
    expect(reads).toEqual([]);
    expect(meter.streams.get('brokkr.queue.jobs')?.callbacks.size).toBe(0);
  });

  it('observes and reads nothing once both are destroyed', async () => {
    await consumer.onModuleDestroy();
    await queueService.onModuleDestroy();

    expect(await meter.collect()).toEqual([]);
    expect(reads).toEqual([]);
    expect(meter.streams.get('brokkr.queue.jobs')?.callbacks.size).toBe(0);
  });
});
