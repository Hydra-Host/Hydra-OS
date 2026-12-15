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
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlResultsConsumer, type ProcessableJob } from '../zctrl-results.consumer';
import { TestableConsumer, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

const ZONE = '550e8400-e29b-41d4-a716-446655440042';
const PLAN = 'scan-7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
const NOW = 1_700_000_000_000;
const SCAN_OUTPUT = { success: true, results: { '10.0.0.0/24': { errored: false, results: {} } } };

function makeStepResultJob(overrides: Record<string, unknown> = {}): ProcessableJob {
  return {
    id: 'job-1',
    name: 'job.result',
    data: {
      plan_id: PLAN,
      step_name: 'network_scan',
      status: 'running',
      device_id: ZONE,
      zone_prefix: ZONE,
      event_type: 'stage_changed',
      action_type: 'network_scan',
      result: null,
      error: null,
      attempt: 0,
      metadata: null,
      timestamp: NOW / 1000,
      ...overrides,
    },
  };
}

describe('ZctrlResultsConsumer — network_scan plan timing', () => {
  let consumer: TestableConsumer;
  let storeScanProgress: Mock;
  let storeScanResult: Mock;
  let prisma: {
    device: { update: Mock; findUnique: Mock };
    server: { updateMany: Mock; createMany: Mock; findUnique: Mock };
    job: { findUnique: Mock; updateMany: Mock };
  };

  beforeEach(async () => {
    storeScanProgress = vi.fn().mockResolvedValue(undefined);
    storeScanResult = vi.fn().mockResolvedValue(undefined);
    prisma = {
      device: { update: vi.fn().mockResolvedValue({}), findUnique: vi.fn().mockResolvedValue(null) },
      server: {
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
        findUnique: vi.fn().mockResolvedValue(null),
      },
      job: { findUnique: vi.fn().mockResolvedValue(null), updateMany: vi.fn().mockResolvedValue({ count: 0 }) },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        zctrlQueueServiceProvider(),
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
        { provide: JobLogWriterService, useValue: { write: vi.fn().mockResolvedValue(undefined) } },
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
        { provide: ZctrlNetworkScanService, useValue: { storeScanProgress, storeScanResult } },
        { provide: DeviceTestRunsService, useValue: { update: vi.fn() } },
        { provide: SanitizationReportService, useValue: { createFromStepResult: vi.fn() } },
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
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  });

  afterEach(() => vi.useRealTimers());

  it('stores the running stamp with the deadline and budget the zone controller published', async () => {
    await consumer.invoke(makeStepResultJob({ deadline_at_ms: NOW + 120_000, budget_ms: 120_000 }));

    expect(storeScanProgress).toHaveBeenCalledWith(PLAN, {
      runningAtMs: NOW,
      deadlineAtMs: NOW + 120_000,
      budgetMs: 120_000,
    });
    expect(storeScanResult).not.toHaveBeenCalled();
  });

  it('stores the running stamp alone for a zone controller that published no deadline', async () => {
    await consumer.invoke(makeStepResultJob());

    expect(storeScanProgress).toHaveBeenCalledWith(PLAN, { runningAtMs: NOW });
  });

  it('stores the step output as the complete result', async () => {
    await consumer.invoke(makeStepResultJob({ status: 'complete', result: SCAN_OUTPUT }));

    expect(storeScanResult).toHaveBeenCalledWith(PLAN, 'complete', SCAN_OUTPUT);
    expect(storeScanProgress).not.toHaveBeenCalled();
  });

  it('stores the failure text when the step fails', async () => {
    await consumer.invoke(
      makeStepResultJob({
        status: 'failed',
        event_type: 'job_failed',
        error: { message: 'Network scan failed: nmap scan failed: exit 1' },
      }),
    );

    expect(storeScanResult).toHaveBeenCalledWith(
      PLAN,
      'failed',
      undefined,
      'Network scan failed: nmap scan failed: exit 1',
    );
    expect(storeScanProgress).not.toHaveBeenCalled();
  });

  it('leaves a running step of another saga to its own handling', async () => {
    await consumer.invoke(makeStepResultJob({ action_type: 'inventory_collection', step_name: 'collect' }));

    expect(storeScanProgress).not.toHaveBeenCalled();
  });

  it('never touches a device or server row for a scan event', async () => {
    await consumer.invoke(makeStepResultJob({ deadline_at_ms: NOW + 120_000, budget_ms: 120_000 }));
    await consumer.invoke(makeStepResultJob({ status: 'complete', result: SCAN_OUTPUT }));
    await consumer.invoke(makeStepResultJob({ status: 'failed', event_type: 'job_failed', error: { message: 'x' } }));

    expect(prisma.device.update).not.toHaveBeenCalled();
    expect(prisma.server.updateMany).not.toHaveBeenCalled();
  });
});
