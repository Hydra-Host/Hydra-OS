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
import { provisionJob, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440042';
const PLAN_ID = 'plan-tee-1';
const NEWER_PLAN_ID = 'plan-tee-2';
const PLAN_CREATED_AT = new Date('2026-09-17T10:00:00Z');
const NEWER_PLAN_CREATED_AT = new Date('2026-09-17T11:00:00Z');

function teeWrite(teeEnabled: boolean) {
  return {
    where: { deviceId: DEVICE_UUID, device: { deletedAt: null } },
    data: { teeEnabled, teeEnabledObservedAt: expect.any(Date) },
  };
}

function makeTeeConfigJob(overrides: Record<string, unknown> = {}) {
  return {
    name: 'job.result',
    data: {
      plan_id: PLAN_ID,
      step_name: 'tee_config',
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
      ...overrides,
    },
  };
}

function makeJobCompletedJob(overrides: Record<string, unknown> = {}) {
  return {
    name: 'job.completed',
    data: {
      plan_id: PLAN_ID,
      device_id: DEVICE_UUID,
      zone_prefix: '1-1-1',
      saga_name: 'provision',
      status: 'complete',
      duration_seconds: 10,
      error: null,
      metadata: null,
      timestamp: Date.now(),
      ...overrides,
    },
  };
}

describe('ZctrlResultsConsumer — tee_config step results', () => {
  let consumer: ZctrlResultsConsumer;
  let prisma: {
    device: { update: Mock; findUnique: Mock };
    server: { findUnique: Mock; updateMany: Mock; createMany: Mock };
    job: { findUnique: Mock };
    lifecycleJob: { findUnique: Mock };
    operatingSystem: { findUnique: Mock };
  };
  let findByIdUnscoped: ReturnType<typeof vi.spyOn>;
  let processResult: (job: unknown) => Promise<void>;
  let dispatchResult: (job: unknown) => Promise<unknown>;

  function teeEnabledWrites() {
    return prisma.server.updateMany.mock.calls.filter(([args]) => 'teeEnabled' in args.data);
  }

  beforeEach(async () => {
    prisma = {
      device: {
        update: vi.fn().mockResolvedValue({}),
        findUnique: vi.fn().mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1' }),
      },
      server: {
        findUnique: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
        createMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
      job: { findUnique: vi.fn() },
      lifecycleJob: {
        findUnique: vi.fn().mockResolvedValue({
          createdAt: PLAN_CREATED_AT,
          payload: {
            operatingSystemSlug: 'ubuntu-noble-vanilla',
            request: { tee: true, operatingSystemSlug: 'ubuntu-noble-vanilla', customizations: null },
          },
        }),
      },
      operatingSystem: { findUnique: vi.fn() },
    };
    findByIdUnscoped = vi
      .spyOn(LifecycleJobRecord, 'findByIdUnscoped')
      .mockResolvedValue(provisionJob(PLAN_ID, DEVICE_UUID));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        zctrlQueueServiceProvider(),
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        ZctrlResultsConsumer,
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
    processResult = (consumer as any).processResult.bind(consumer);
    dispatchResult = (consumer as any).dispatchResult.bind(consumer);
  });

  afterEach(() => vi.restoreAllMocks());

  it('records tee enabled after a verified enable', async () => {
    await processResult(makeTeeConfigJob({ result: { action: 'enabled', success: true } }));

    expect(prisma.server.updateMany).toHaveBeenCalledWith(teeWrite(true));
  });

  it('records tee disabled after a disable', async () => {
    await processResult(makeTeeConfigJob({ result: { action: 'disabled' } }));

    expect(prisma.server.updateMany).toHaveBeenCalledWith(teeWrite(false));
  });

  it('records tee enabled after a verified skip', async () => {
    await processResult(
      makeTeeConfigJob({ result: { skipped: true, reason: 'current=true, requested=true', success: true } }),
    );

    expect(prisma.server.updateMany).toHaveBeenCalledWith(teeWrite(true));
  });

  it('writes nothing for a skip without verification', async () => {
    await processResult(makeTeeConfigJob({ result: { skipped: true, reason: 'current=false, requested=false' } }));

    expect(teeEnabledWrites()).toEqual([]);
  });

  it('writes nothing for an enable that reports success false', async () => {
    await processResult(makeTeeConfigJob({ result: { action: 'enabled', success: false } }));

    expect(teeEnabledWrites()).toEqual([]);
  });

  it('writes nothing for a failed tee_config step', async () => {
    await processResult(
      makeTeeConfigJob({
        event_type: 'job_failed',
        status: 'failed',
        error: { message: 'enableTee failed: TEE was not enabled on the device' },
      }),
    );

    expect(teeEnabledWrites()).toEqual([]);
  });

  it('refuses a result whose plan is bound to another device', async () => {
    findByIdUnscoped.mockResolvedValue(provisionJob(PLAN_ID, 'other-device'));

    const outcome = await dispatchResult(makeTeeConfigJob({ result: { action: 'enabled', success: true } }));

    expect(String(outcome)).toBe('Symbol(zctrl-results:handler-soft-fail)');
    expect(teeEnabledWrites()).toEqual([]);
  });

  it('writes nothing for a result from a superseded plan', async () => {
    prisma.device.findUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: '1-1-1', lastJobId: NEWER_PLAN_ID });
    prisma.lifecycleJob.findUnique.mockImplementation(({ where }: { where: { id: string } }) =>
      Promise.resolve({ createdAt: where.id === NEWER_PLAN_ID ? NEWER_PLAN_CREATED_AT : PLAN_CREATED_AT }),
    );

    await processResult(makeTeeConfigJob({ result: { action: 'enabled', success: true } }));

    expect(teeEnabledWrites()).toEqual([]);
  });

  it('writes nothing for a tee_config result outside the provision saga', async () => {
    await processResult(makeTeeConfigJob({ action_type: 'deprovision', result: { action: 'disabled' } }));

    expect(teeEnabledWrites()).toEqual([]);
  });

  const COMPLETED_PROVISIONS: { name: string; payload: Record<string, unknown> }[] = [
    {
      name: 'the tee flag in the stored request',
      payload: {
        operatingSystemSlug: 'ubuntu-noble-vanilla',
        request: { tee: true, operatingSystemSlug: 'ubuntu-noble-vanilla', customizations: null },
      },
    },
    {
      name: 'a tee base variant in the stored request',
      payload: {
        operatingSystemSlug: 'ubuntu-noble-tee',
        request: { tee: false, operatingSystemSlug: 'ubuntu-noble-tee', customizations: null },
      },
    },
    {
      name: 'the tee-setup layer in the stored request',
      payload: {
        operatingSystemSlug: 'ubuntu-noble-vanilla',
        request: { tee: false, operatingSystemSlug: 'ubuntu-noble-vanilla', customizations: ['tee-setup'] },
      },
    },
    {
      name: 'no tee signal in the stored request',
      payload: {
        operatingSystemSlug: 'ubuntu-noble-vanilla',
        request: { tee: false, operatingSystemSlug: 'ubuntu-noble-vanilla', customizations: null },
      },
    },
    {
      name: 'the tee flag at the top level of a reprovision payload',
      payload: { operatingSystemSlug: 'ubuntu-noble-vanilla', tee: true, customizations: null },
    },
    {
      name: 'the tee-setup layer at the top level of a reprovision payload',
      payload: { operatingSystemSlug: 'ubuntu-noble-vanilla', tee: false, customizations: ['tee-setup'] },
    },
    {
      name: 'a tee base variant at the top level of a reprovision payload',
      payload: { operatingSystemSlug: 'ubuntu-noble-tee', tee: false, customizations: null },
    },
    {
      name: 'no tee signal at the top level of a reprovision payload',
      payload: { operatingSystemSlug: 'ubuntu-noble-vanilla', tee: false, customizations: null },
    },
  ];

  it.each(COMPLETED_PROVISIONS)('writes nothing when a provision completes with $name', async ({ payload }) => {
    prisma.lifecycleJob.findUnique.mockResolvedValue({ createdAt: PLAN_CREATED_AT, payload });

    await processResult(makeJobCompletedJob());

    expect(teeEnabledWrites()).toEqual([]);
  });

  it('writes nothing when a provision of a legacy job completes', async () => {
    findByIdUnscoped.mockResolvedValue(null);
    prisma.lifecycleJob.findUnique.mockResolvedValue(null);
    prisma.job.findUnique.mockResolvedValue({
      deviceId: DEVICE_UUID,
      createdAt: PLAN_CREATED_AT,
      job: {
        operatingSystemSlug: 'ubuntu-noble-tee',
        request: { tee: false, operatingSystemSlug: 'ubuntu-noble-tee', customizations: null },
      },
    });

    await processResult(makeJobCompletedJob());

    expect(teeEnabledWrites()).toEqual([]);
  });

  it('writes nothing when a provision fails', async () => {
    await processResult(makeJobCompletedJob({ status: 'failed' }));

    expect(teeEnabledWrites()).toEqual([]);
  });

  it('writes nothing when a deprovision completes', async () => {
    await processResult(makeJobCompletedJob({ saga_name: 'deprovision' }));

    expect(teeEnabledWrites()).toEqual([]);
  });

  it('keeps the observation as the only write when the provision that requested TEE completes', async () => {
    await processResult(makeTeeConfigJob({ result: { action: 'disabled' } }));
    await processResult(makeJobCompletedJob());

    expect(teeEnabledWrites()).toEqual([[teeWrite(false)]]);
  });

  it('leaves the stored state when tee_config recorded no observation and the provision completes', async () => {
    await processResult(makeTeeConfigJob({ result: { skipped: true, reason: 'current=false, requested=true' } }));
    await processResult(makeJobCompletedJob());

    expect(teeEnabledWrites()).toEqual([]);
  });
});
