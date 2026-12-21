import { Test, TestingModule } from '@nestjs/testing';
import { JobType, LifecycleJobPhase, RequestSource } from '@repo/database';
import { DeviceTelemetrySync, LifecycleJobRecord, SYSTEM_JOB_SAGAS } from '@repo/lifecycle';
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

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440077';
const PLAN = 'lifecycle-job-1';
const ZONE = 'zone-uuid-1';
const SYSTEM_SAGAS = Object.values(SYSTEM_JOB_SAGAS);

function systemJob(overrides: {
  jobType: JobType;
  deviceId: string | null;
  payload: Record<string, unknown>;
}): LifecycleJobRecord {
  return LifecycleJobRecord.build({
    id: PLAN,
    phase: LifecycleJobPhase.DISPATCHED,
    deploymentId: null,
    organizationId: null,
    performedBy: null,
    source: RequestSource.SYSTEM,
    ...overrides,
  });
}

function enrichmentJob(zoneId: string): LifecycleJobRecord {
  return systemJob({ jobType: JobType.Enrichment, deviceId: null, payload: { source: 'manual', zoneId } });
}

function deviceJob(deviceId: string): LifecycleJobRecord {
  return systemJob({ jobType: JobType.InventoryCollection, deviceId, payload: {} });
}

function stepResultJob(actionType: string, data: Record<string, unknown> = {}): ProcessableJob {
  return {
    id: 'r1',
    name: 'job.result',
    data: {
      plan_id: PLAN,
      step_name: 'collect',
      status: 'running',
      device_id: DEVICE_UUID,
      zone_prefix: ZONE,
      event_type: 'stage_changed',
      action_type: actionType,
      result: null,
      error: null,
      attempt: 0,
      metadata: null,
      timestamp: Date.now(),
      ...data,
    },
  };
}

function deviceHealthJob(): ProcessableJob {
  return {
    id: 'h1',
    name: 'device_health',
    data: { job_id: PLAN, device_id: DEVICE_UUID, zone_prefix: ZONE, powered_on: null },
  };
}

function jobCompletedJob(sagaName: string, data: Record<string, unknown> = {}): ProcessableJob {
  return {
    id: 'c1',
    name: 'job.completed',
    data: {
      plan_id: PLAN,
      device_id: DEVICE_UUID,
      zone_prefix: ZONE,
      saga_name: sagaName,
      status: 'complete',
      duration_seconds: 3,
      error: null,
      metadata: null,
      timestamp: Date.now(),
      ...data,
    },
  };
}

describe('ZctrlResultsConsumer — system sagas reach the lifecycle engine', () => {
  let consumer: TestableConsumer;
  let applyStepResult: Mock;
  let applyJobCompleted: Mock;
  let findByIdUnscoped: ReturnType<typeof vi.spyOn>;
  let deviceFindUnique: Mock;
  let jobFindUnique: Mock;
  let testRunUpdate: Mock;
  let jobLogWrite: Mock;
  let warn: Mock;
  let error: Mock;
  let debug: Mock;
  let healthCreate: Mock;

  async function buildConsumer(): Promise<void> {
    counterAdd.mockClear();
    healthCreate = vi.fn().mockResolvedValue({ id: 'health-1', testedAt: new Date(0) });
    applyStepResult = vi.fn().mockResolvedValue(true);
    applyJobCompleted = vi.fn().mockResolvedValue(true);
    findByIdUnscoped = vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(deviceJob(DEVICE_UUID));
    deviceFindUnique = vi.fn().mockResolvedValue({ id: DEVICE_UUID, zoneId: ZONE });
    jobFindUnique = vi.fn().mockResolvedValue(null);
    testRunUpdate = vi.fn().mockResolvedValue({});
    jobLogWrite = vi.fn().mockResolvedValue(undefined);
    warn = vi.fn();
    error = vi.fn();
    debug = vi.fn();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        zctrlQueueServiceProvider(),
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
        { provide: JobLogWriterService, useValue: { write: jobLogWrite } },
        {
          provide: SealedEnvelopeService,
          useValue: { isZoneEnrolled: vi.fn().mockResolvedValue(false), openZctrlToHub: vi.fn() },
        },
        {
          provide: PrismaClient,
          useValue: {
            device: {
              update: vi.fn().mockResolvedValue({}),
              findUnique: deviceFindUnique,
            },
            job: { findUnique: jobFindUnique },
            lifecycleJob: { findUnique: vi.fn().mockResolvedValue(null) },
            deviceHealthCheck: { create: healthCreate },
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
        { provide: DeviceTestRunsService, useValue: { update: testRunUpdate } },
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
          useValue: { applyStepResult, applyJobCompleted, applyPhoneHome: vi.fn() },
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
            warn,
            error,
            debug,
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    consumer = module.get(ZctrlResultsConsumer);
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

  it.each(SYSTEM_SAGAS)('applies %s step results through the engine', async (saga) => {
    await consumer.invoke(stepResultJob(saga));

    expect(applyStepResult).toHaveBeenCalledWith(expect.objectContaining({ plan_id: PLAN, action_type: saga }));
  });

  it.each(SYSTEM_SAGAS)('applies %s completions through the engine', async (saga) => {
    await consumer.invoke(jobCompletedJob(saga));

    expect(applyJobCompleted).toHaveBeenCalledWith(expect.objectContaining({ plan_id: PLAN, saga_name: saga }));
  });

  it('leaves a network_scan completion to its own handler', async () => {
    await consumer.invoke(jobCompletedJob('network_scan'));

    expect(applyJobCompleted).not.toHaveBeenCalled();
  });

  describe('enrich_via_pxe for an enrichment job that has no device', () => {
    beforeEach(() => {
      deviceFindUnique.mockResolvedValue(null);
      findByIdUnscoped.mockResolvedValue(enrichmentJob(ZONE));
    });

    it('writes the hub job-log line under the job id in the zone the job was started for', async () => {
      await consumer.invoke(stepResultJob('enrich_via_pxe', { device_id: ZONE }));

      expect(jobLogWrite).toHaveBeenCalledExactlyOnceWith(
        ZONE,
        PLAN,
        'info',
        'Step collect: running',
        'ZctrlResultsConsumer',
      );
      expect(jobFindUnique).toHaveBeenCalledOnce();
    });

    it('writes the hub job-log line when the device slot carries the plan id, as the zone controller echoes it', async () => {
      await consumer.invoke(stepResultJob('enrich_via_pxe', { device_id: PLAN }));

      expect(jobLogWrite).toHaveBeenCalledExactlyOnceWith(
        ZONE,
        PLAN,
        'info',
        'Step collect: running',
        'ZctrlResultsConsumer',
      );
    });

    it('drops the job-log line when the device slot names another zone', async () => {
      await consumer.invoke(stepResultJob('enrich_via_pxe', { device_id: 'another-zone' }));

      expect(jobLogWrite).not.toHaveBeenCalled();
    });

    it('refuses to mutate the job when the device slot names neither the plan nor the zone', async () => {
      await consumer.invoke(stepResultJob('enrich_via_pxe', { device_id: 'another-zone' }));
      await consumer.invoke(jobCompletedJob('enrich_via_pxe', { device_id: 'another-zone' }));

      expect(applyStepResult).not.toHaveBeenCalled();
      expect(applyJobCompleted).not.toHaveBeenCalled();
    });

    it('applies a step result carrying the zone id in the device slot', async () => {
      await consumer.invoke(stepResultJob('enrich_via_pxe', { device_id: ZONE }));

      expect(applyStepResult).toHaveBeenCalledWith(
        expect.objectContaining({ plan_id: PLAN, action_type: 'enrich_via_pxe', device_id: ZONE }),
      );
    });

    it('settles the completion through the engine without a Device row', async () => {
      await consumer.invoke(jobCompletedJob('enrich_via_pxe', { device_id: ZONE }));

      expect(applyJobCompleted).toHaveBeenCalledWith(
        expect.objectContaining({ plan_id: PLAN, saga_name: 'enrich_via_pxe', status: 'complete' }),
      );
    });

    it('forwards the step deadline to the engine', async () => {
      await consumer.invoke(
        stepResultJob('enrich_via_pxe', {
          device_id: ZONE,
          step_name: 'wait_for_dhcp_offer',
          deadline_at_ms: 1_790_000_180_000,
        }),
      );

      expect(applyStepResult).toHaveBeenCalledWith(expect.objectContaining({ deadline_at_ms: 1_790_000_180_000 }));
    });

    it('forwards a coded warning to the engine', async () => {
      const warning = { code: 'PXE-117', message: 'The kernel fell back to DHCP' };
      await consumer.invoke(
        stepResultJob('enrich_via_pxe', {
          device_id: ZONE,
          step_name: 'wait_for_live_contact',
          status: 'complete',
          warning,
        }),
      );

      expect(applyStepResult).toHaveBeenCalledWith(expect.objectContaining({ warning }));
    });

    it('logs and acks a warning that is not a coded finding before it reaches the engine', async () => {
      await expect(
        consumer.invoke(stepResultJob('enrich_via_pxe', { device_id: ZONE, warning: { message: 'no code' } })),
      ).resolves.toBeUndefined();

      expect(error).toHaveBeenCalledWith(expect.stringMatching(/job\.result: invalid payload/));
      expect(applyStepResult).not.toHaveBeenCalled();
    });
  });

  describe('completion for a soft-deleted device', () => {
    afterEach(() => vi.restoreAllMocks());

    beforeEach(() => {
      deviceFindUnique.mockResolvedValue(null);
    });

    it('still settles an inventory_collection job through the engine and warns', async () => {
      await consumer.invoke(jobCompletedJob('inventory_collection'));

      expect(applyJobCompleted).toHaveBeenCalledWith(
        expect.objectContaining({ plan_id: PLAN, saga_name: 'inventory_collection' }),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('settled only the lifecycle job'), PLAN);
    });

    it('settles an enrich_via_pxe completion, whose device slot holds the zone, without a warning', async () => {
      findByIdUnscoped.mockResolvedValue(enrichmentJob(ZONE));

      await consumer.invoke(jobCompletedJob('enrich_via_pxe', { device_id: ZONE }));

      expect(applyJobCompleted).toHaveBeenCalledWith(
        expect.objectContaining({ plan_id: PLAN, saga_name: 'enrich_via_pxe' }),
      );
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('settled only the lifecycle job'), PLAN);
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('settled only the lifecycle job'), PLAN);
    });

    it('still runs the plan correlation gate before settling a system saga', async () => {
      findByIdUnscoped.mockResolvedValue(deviceJob('some-other-device'));

      await consumer.invoke(jobCompletedJob('inventory_collection'));

      expect(applyJobCompleted).not.toHaveBeenCalled();
    });

    it('drops a provision completion without reaching the engine', async () => {
      await consumer.invoke(jobCompletedJob('provision'));

      expect(applyJobCompleted).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('dropping job.completed'), PLAN);
    });

    it('logs a BMC credential check, whose device slot holds its plan id, at debug without a warning', async () => {
      await consumer.invoke(jobCompletedJob('power_status', { device_id: PLAN }));

      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('dropping job.completed'), PLAN);
      expect(debug).toHaveBeenCalledOnce();
      expect(debug).toHaveBeenCalledWith(
        expect.stringContaining('BMC credential check finished (plan=lifecycle-job-1, status=complete)'),
        PLAN,
      );
      expect(applyJobCompleted).not.toHaveBeenCalled();
    });

    it('still warns and drops a power_status completion for a missing real device', async () => {
      await consumer.invoke(jobCompletedJob('power_status'));

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('dropping job.completed'), PLAN);
      expect(applyJobCompleted).not.toHaveBeenCalled();
    });
  });

  describe('plan ↔ device correlation without a legacy Job row', () => {
    it('correlates a plan known only to LifecycleJob and does not warn about a missing row', async () => {
      await consumer.invoke(stepResultJob('inventory_collection'));

      expect(findByIdUnscoped).toHaveBeenCalledWith(PLAN);
      expect(applyStepResult).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('WOULD REFUSE'), PLAN);
    });

    it('rejects a result whose LifecycleJob is bound to another device', async () => {
      findByIdUnscoped.mockResolvedValue(deviceJob('some-other-device'));

      await consumer.invoke(stepResultJob('inventory_collection'));
      await consumer.invoke(jobCompletedJob('inventory_collection'));

      expect(applyStepResult).not.toHaveBeenCalled();
      expect(applyJobCompleted).not.toHaveBeenCalled();
    });

    it('proceeds for a zone-local inventory_collection with no row', async () => {
      await buildConsumerIn('enforce');
      findByIdUnscoped.mockResolvedValue(null);

      await consumer.invoke(stepResultJob('inventory_collection'));
      await consumer.invoke(jobCompletedJob('inventory_collection'));

      expect(applyStepResult).toHaveBeenCalledOnce();
      expect(applyJobCompleted).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('WOULD REFUSE'), PLAN);
      expect(counterAdd).not.toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, expect.anything());
    });

    it('logs WOULD REFUSE and proceeds in observe mode when neither table knows the plan', async () => {
      await buildConsumerIn('observe');
      findByIdUnscoped.mockResolvedValue(null);

      await consumer.invoke(stepResultJob('provision'));

      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/^WOULD REFUSE result for plan .*: no Job or LifecycleJob row/),
        PLAN,
      );
      expect(counterAdd).toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, {
        reason: 'uncorrelated_plan_observed',
      });
      expect(applyStepResult).toHaveBeenCalledOnce();
    });

    it('refuses in enforce mode when neither table knows the plan', async () => {
      await buildConsumerIn('enforce');
      findByIdUnscoped.mockResolvedValue(null);

      await consumer.invoke(stepResultJob('provision'));

      expect(applyStepResult).not.toHaveBeenCalled();
      expect(counterAdd).toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, { reason: 'uncorrelated_plan' });
    });

    it('proceeds for a device health result with no row in enforce mode', async () => {
      await buildConsumerIn('enforce');
      findByIdUnscoped.mockResolvedValue(null);

      await consumer.invoke(deviceHealthJob());

      expect(healthCreate).toHaveBeenCalledOnce();
      expect(counterAdd).not.toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, expect.anything());
    });

    it('proceeds for a secret_reveal completion with no row in enforce mode', async () => {
      await buildConsumerIn('enforce');
      findByIdUnscoped.mockResolvedValue(null);

      await consumer.invoke(jobCompletedJob('secret_reveal'));

      expect(counterAdd).not.toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, expect.anything());
    });

    describe('exempt results of a zone that does not own the device', () => {
      it('logs WOULD REFUSE and writes the health row in observe mode', async () => {
        await buildConsumerIn('observe');
        deviceFindUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: 'another-zone' });
        findByIdUnscoped.mockResolvedValue(null);

        await consumer.invoke(deviceHealthJob());

        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/^WOULD REFUSE result for device .*: zone .* does not own it/),
          expect.anything(),
        );
        expect(counterAdd).toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, {
          reason: 'exempt_zone_mismatch_observed',
        });
        expect(healthCreate).toHaveBeenCalledOnce();
      });

      it('refuses the health result in enforce mode', async () => {
        await buildConsumerIn('enforce');
        deviceFindUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: 'another-zone' });
        findByIdUnscoped.mockResolvedValue(null);

        await consumer.invoke(deviceHealthJob());

        expect(healthCreate).not.toHaveBeenCalled();
        expect(counterAdd).toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, {
          reason: 'exempt_zone_mismatch',
        });
      });

      it('logs WOULD REFUSE and settles an inventory_collection completion in observe mode', async () => {
        await buildConsumerIn('observe');
        deviceFindUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: 'another-zone' });
        findByIdUnscoped.mockResolvedValue(null);

        await consumer.invoke(jobCompletedJob('inventory_collection'));

        expect(counterAdd).toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, {
          reason: 'exempt_zone_mismatch_observed',
        });
        expect(applyJobCompleted).toHaveBeenCalledOnce();
      });

      it('refuses an inventory_collection completion in enforce mode', async () => {
        await buildConsumerIn('enforce');
        deviceFindUnique.mockResolvedValue({ id: DEVICE_UUID, zoneId: 'another-zone' });
        findByIdUnscoped.mockResolvedValue(null);

        await consumer.invoke(jobCompletedJob('inventory_collection'));

        expect(applyJobCompleted).not.toHaveBeenCalled();
        expect(counterAdd).toHaveBeenCalledWith('brokkr.bridge_results.rejected', 1, {
          reason: 'exempt_zone_mismatch',
        });
      });
    });
  });

  describe('gpu_validation results', () => {
    const data = { skipped: true, reason: 'No usable NVIDIA GPUs', gpu_check: null };

    it('stores the report step result on its test run', async () => {
      await consumer.invoke(
        stepResultJob('gpu_validation', {
          step_name: 'gpu_validation_result',
          status: 'completed',
          result: { test_type: 'GpuValidation', test_run_id: 'run-1', test_passed: false, data },
        }),
      );

      expect(testRunUpdate).toHaveBeenCalledWith(
        'run-1',
        { status: 'Completed', testPassed: false, data },
        DEVICE_UUID,
      );
    });

    it('leaves the test run alone for the other steps of the saga', async () => {
      await consumer.invoke(
        stepResultJob('gpu_validation', {
          step_name: 'run_gpuval',
          status: 'complete',
          result: { error: 'gpuval wrote no report.json (exit 3)' },
        }),
      );

      expect(testRunUpdate).not.toHaveBeenCalled();
      expect(applyStepResult).toHaveBeenCalledOnce();
    });
  });
});
