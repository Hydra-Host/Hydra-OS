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
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlQueueService } from '../zctrl-queue.service';
import { ZctrlResultsConsumer } from '../zctrl-results.consumer';

type GaugeCallback = (observable: { observe: Mock }) => Promise<unknown>;

const { gaugeCallbacks, gaugeCreations, getJobCounts } = vi.hoisted(() => ({
  gaugeCallbacks: new Set<GaugeCallback>(),
  gaugeCreations: [] as string[],
  getJobCounts: vi.fn(),
}));
vi.mock('@repo/telemetry', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getTelemetryMeter: () => ({
    createCounter: () => ({ add: vi.fn() }),
    createHistogram: () => ({ record: vi.fn() }),
    createObservableGauge: (name: string) => (
      gaugeCreations.push(name),
      {
        addCallback: (callback: GaugeCallback) => {
          if (name === 'brokkr.queue.jobs') gaugeCallbacks.add(callback);
        },
        removeCallback: (callback: GaugeCallback) => gaugeCallbacks.delete(callback),
      }
    ),
  }),
  getBullMqTelemetry: () => undefined,
}));
vi.mock('bullmq', () => ({
  Queue: class {
    getJobCounts = getJobCounts;
    close = vi.fn();
  },
  Worker: class {
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));

describe('ZctrlResultsConsumer — brokkr.queue.jobs gauge for results:inbox', () => {
  let consumer: ZctrlResultsConsumer;
  let loggerDebug: Mock;

  beforeEach(async () => {
    gaugeCallbacks.clear();
    gaugeCreations.length = 0;
    getJobCounts.mockReset();
    loggerDebug = vi.fn();

    // A Nest-built provider, not `new`: the forwardRef constructor params make Nest assemble the instance
    // by Object.assign onto a placeholder, which is the path the gauge callback must survive.
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ZctrlResultsConsumer,
        { provide: JobLogWriterService, useValue: { write: vi.fn() } },
        ZctrlQueueService,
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
        {
          provide: 'LoggerServiceZctrlQueueService',
          useValue: {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
        {
          provide: 'LoggerServiceZctrlResultsConsumer',
          useValue: {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: loggerDebug,
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    consumer = module.get(ZctrlResultsConsumer);
  });

  const collect = async () => {
    const observe = vi.fn();
    for (const callback of gaugeCallbacks) await callback({ observe });
    return observe;
  };

  it('observes the results inbox depth by state under queue=results:inbox once bootstrapped', async () => {
    getJobCounts.mockResolvedValue({ waiting: 3, active: 1, failed: 7, delayed: 0 });
    consumer.onApplicationBootstrap();

    const observe = await collect();

    expect(getJobCounts).toHaveBeenCalledExactlyOnceWith('waiting', 'active', 'failed', 'delayed');
    expect(observe).toHaveBeenCalledTimes(4);
    expect(observe).toHaveBeenCalledWith(3, { queue: 'results:inbox', state: 'waiting' });
    expect(observe).toHaveBeenCalledWith(1, { queue: 'results:inbox', state: 'active' });
    expect(observe).toHaveBeenCalledWith(7, { queue: 'results:inbox', state: 'failed' });
    expect(observe).toHaveBeenCalledWith(0, { queue: 'results:inbox', state: 'delayed' });
  });

  it('swallows a count read failure and logs it at debug', async () => {
    getJobCounts.mockRejectedValue(new Error('redis down'));
    consumer.onApplicationBootstrap();

    const observe = await collect();

    expect(observe).not.toHaveBeenCalled();
    expect(loggerDebug).toHaveBeenCalledWith(expect.stringContaining('redis down'));
  });

  it('registers brokkr.queue.jobs once in the hub and feeds the results inbox into that instrument', async () => {
    getJobCounts.mockResolvedValue({ waiting: 3, active: 1, failed: 7, delayed: 0 });
    consumer.onApplicationBootstrap();

    expect(gaugeCreations.filter((name) => name === 'brokkr.queue.jobs')).toHaveLength(1);
    expect((await collect()).mock.calls).toContainEqual([3, { queue: 'results:inbox', state: 'waiting' }]);
  });

  it('stops feeding the results inbox on module destroy and leaves the hub registration in place', async () => {
    getJobCounts.mockResolvedValue({ waiting: 3, active: 1, failed: 7, delayed: 0 });
    consumer.onApplicationBootstrap();
    expect(gaugeCallbacks.size).toBe(1);

    await consumer.onModuleDestroy();
    getJobCounts.mockClear();

    expect(await collect()).not.toHaveBeenCalled();
    expect(getJobCounts).not.toHaveBeenCalled();
    expect(gaugeCallbacks.size).toBe(1);
  });
});
