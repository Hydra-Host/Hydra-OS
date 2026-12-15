import { PLUGIN_ENABLED_IDS, type PluginZoneControllerSagaResult } from '@hydrahost/plugin-sdk';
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
import { PluginZctrlResultRouter } from '../../plugin-sagas/plugin-zctrl-result-router';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import { ZctrlResultsConsumer, type ProcessableJob } from '../zctrl-results.consumer';
import { TestableConsumer, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

const ZONE = '7d3c2f0e-0000-4000-8000-000000000001';
const PLAN = 'ufm-3f0f7a1e-5b4e-4c55-9d1a-000000000001';
const SAGA = 'plugin:ufm:ib_partition_apply';

function stepResultJob(actionType: string, overrides: Record<string, unknown> = {}): ProcessableJob {
  return {
    id: 'r1',
    name: 'job.result',
    data: {
      plan_id: PLAN,
      step_name: 'read',
      status: 'complete',
      device_id: '',
      zone_prefix: ZONE,
      event_type: 'stage_changed',
      action_type: actionType,
      result: { listing_hash: 'abc' },
      error: null,
      attempt: 0,
      metadata: { saga_name: actionType, original_payload: { lock_key: ZONE } },
      timestamp: Date.now() / 1000,
      ...overrides,
    },
  };
}

function jobCompletedJob(sagaName: string): ProcessableJob {
  return {
    id: 'c1',
    name: 'job.completed',
    data: {
      plan_id: PLAN,
      device_id: '',
      zone_prefix: ZONE,
      saga_name: sagaName,
      status: 'complete',
      duration_seconds: 2,
      error: null,
      metadata: { saga_name: sagaName },
      timestamp: Date.now() / 1000,
    },
  };
}

async function buildConsumer(
  router: PluginZctrlResultRouter | null,
  enabledPluginIds: ReadonlySet<string> | null = null,
) {
  const deviceFindUnique = vi.fn().mockResolvedValue(null);
  const lifecycleJobFindUnique = vi.fn().mockResolvedValue(null);
  const applyStepResult = vi.fn().mockResolvedValue(false);
  const applyJobCompleted = vi.fn().mockResolvedValue(false);
  const warn = vi.fn();
  const error = vi.fn();
  const module: TestingModule = await Test.createTestingModule({
    providers: [
      zctrlQueueServiceProvider(),
      {
        provide: DeviceTelemetrySync,
        useValue: createDeviceTelemetrySyncMock(),
      },
      { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
      ...(router === null ? [] : [{ provide: PluginZctrlResultRouter, useValue: router }]),
      ...(enabledPluginIds === null ? [] : [{ provide: PLUGIN_ENABLED_IDS, useValue: enabledPluginIds }]),
      { provide: JobLogWriterService, useValue: { write: vi.fn().mockResolvedValue(undefined) } },
      {
        provide: SealedEnvelopeService,
        useValue: { isZoneEnrolled: vi.fn().mockResolvedValue(false), openZctrlToHub: vi.fn() },
      },
      {
        provide: PrismaClient,
        useValue: {
          device: { update: vi.fn().mockResolvedValue({}), findUnique: deviceFindUnique },
          job: { findUnique: vi.fn().mockResolvedValue(null) },
          lifecycleJob: { findUnique: lifecycleJobFindUnique },
        },
      },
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
      { provide: LifecycleInboundService, useValue: { applyStepResult, applyJobCompleted, applyPhoneHome: vi.fn() } },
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
          warn,
          error,
          debug: vi.fn(),
          verbose: vi.fn(),
          setContext: vi.fn().mockReturnThis(),
        },
      },
    ],
  }).compile();
  const consumer = module.get<ZctrlResultsConsumer>(ZctrlResultsConsumer);
  if (!(consumer instanceof TestableConsumer)) throw new Error('expected TestableConsumer');
  return { consumer, deviceFindUnique, lifecycleJobFindUnique, applyStepResult, applyJobCompleted, warn, error };
}

describe('ZctrlResultsConsumer — plugin zone controller sagas', () => {
  let router: PluginZctrlResultRouter;
  let handler: Mock<(result: PluginZoneControllerSagaResult) => Promise<void>>;

  beforeEach(() => {
    router = new PluginZctrlResultRouter();
    handler = vi.fn().mockResolvedValue(undefined);
  });

  it('routes a plugin job.result to its handler without touching devices or the lifecycle engine', async () => {
    router.register(SAGA, handler);
    const built = await buildConsumer(router);

    await built.consumer.invoke(stepResultJob(SAGA));

    expect(handler).toHaveBeenCalledWith({
      kind: 'step',
      planId: PLAN,
      zoneId: ZONE,
      saga: 'ib_partition_apply',
      stepName: 'read',
      status: 'complete',
      eventType: 'stage_changed',
      attempt: 0,
      result: { listing_hash: 'abc' },
      error: null,
      metadata: { saga_name: SAGA, original_payload: { lock_key: ZONE } },
    });
    expect(built.deviceFindUnique).not.toHaveBeenCalled();
    expect(built.lifecycleJobFindUnique).not.toHaveBeenCalled();
    expect(built.applyStepResult).not.toHaveBeenCalled();
  });

  it('routes a failed plugin step with its error message', async () => {
    router.register(SAGA, handler);
    const built = await buildConsumer(router);

    await built.consumer.invoke(
      stepResultJob(SAGA, {
        step_name: 'probe',
        status: 'failed',
        event_type: 'job_failed',
        result: { error_code: 'ufm_unreachable' },
        error: { message: 'ufm_unreachable: no candidate answered' },
      }),
    );

    expect(handler).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'step',
        stepName: 'probe',
        eventType: 'job_failed',
        result: { error_code: 'ufm_unreachable' },
        error: 'ufm_unreachable: no candidate answered',
      }),
    );
  });

  it('keeps a plugin saga plan row from its handler and the lifecycle engine', async () => {
    router.register(SAGA, handler);
    const built = await buildConsumer(router);

    await built.consumer.invoke(
      stepResultJob(SAGA, { step_name: '__plan__', status: 'running', result: { steps: [] } }),
    );

    expect(handler).not.toHaveBeenCalled();
    expect(built.applyStepResult).not.toHaveBeenCalled();
    expect(built.deviceFindUnique).not.toHaveBeenCalled();
  });

  it('routes a plugin job.completed before the Device lookup', async () => {
    router.register(SAGA, handler);
    const built = await buildConsumer(router);

    await built.consumer.invoke(jobCompletedJob(SAGA));

    expect(handler).toHaveBeenCalledWith({
      kind: 'completed',
      planId: PLAN,
      zoneId: ZONE,
      saga: 'ib_partition_apply',
      status: 'complete',
      durationSeconds: 2,
      error: null,
      metadata: { saga_name: SAGA },
    });
    expect(built.deviceFindUnique).not.toHaveBeenCalled();
    expect(built.applyJobCompleted).not.toHaveBeenCalled();
  });

  it('logs and drops a result for a plugin saga whose plugin is not enabled on this hub', async () => {
    router.register('plugin:other:audit', handler);
    const built = await buildConsumer(router, new Set(['other']));

    await expect(built.consumer.invoke(stepResultJob(SAGA))).resolves.toBeUndefined();
    await expect(built.consumer.invoke(jobCompletedJob(SAGA))).resolves.toBeUndefined();

    expect(handler).not.toHaveBeenCalled();
    expect(built.warn).toHaveBeenCalledWith(
      expect.stringContaining(`No plugin handler for zone controller saga ${SAGA}`),
      PLAN,
    );
    expect(built.deviceFindUnique).not.toHaveBeenCalled();
  });

  it('fails the results job when an enabled plugin has no handler for its own saga', async () => {
    router.register('plugin:other:audit', handler);
    const built = await buildConsumer(router, new Set(['other', 'ufm']));

    await expect(built.consumer.invoke(stepResultJob(SAGA))).rejects.toThrow(/enabled but has no result handler/);
    await expect(built.consumer.invoke(jobCompletedJob(SAGA))).rejects.toThrow(/enabled but has no result handler/);

    expect(handler).not.toHaveBeenCalled();
    expect(built.error).toHaveBeenCalledWith(expect.stringContaining(`Plugin ufm is enabled`), undefined, PLAN);
    expect(built.deviceFindUnique).not.toHaveBeenCalled();
  });

  it('drops plugin results without throwing when no router is wired', async () => {
    const built = await buildConsumer(null);

    await expect(built.consumer.invoke(stepResultJob(SAGA))).resolves.toBeUndefined();
    await expect(built.consumer.invoke(jobCompletedJob(SAGA))).resolves.toBeUndefined();

    expect(built.deviceFindUnique).not.toHaveBeenCalled();
  });

  it('isolates a throwing plugin handler instead of failing the results job', async () => {
    router.register(SAGA, vi.fn().mockRejectedValue(new Error('plugin db down')));
    const built = await buildConsumer(router);

    await expect(built.consumer.invoke(stepResultJob(SAGA))).resolves.toBeUndefined();

    expect(built.error).toHaveBeenCalledWith(expect.stringContaining('plugin db down'), undefined, PLAN);
  });

  it.each(['plugin:UFM:x', 'pluginufm:x', 'plugin::x'])(
    'does not route the malformed name %s to a plugin handler',
    async (actionType) => {
      router.register(SAGA, handler);
      const built = await buildConsumer(router);

      await built.consumer.invoke(stepResultJob(actionType));

      expect(handler).not.toHaveBeenCalled();
    },
  );

  it('keeps routing core sagas through the device path', async () => {
    router.register(SAGA, handler);
    const built = await buildConsumer(router);

    await built.consumer.invoke(jobCompletedJob('provision'));

    expect(handler).not.toHaveBeenCalled();
    expect(built.deviceFindUnique).toHaveBeenCalled();
  });
});
