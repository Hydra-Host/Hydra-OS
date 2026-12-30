// Proves the hub applies a result that names a device only from the zone that owns it, or for a secret reveal from the zone it asked, in both correlation modes.
// Setup: the consumer over a Prisma fake that holds devices of several zones; a dependency the tests do not name is auto-mocked.
import { PLUGIN_ENABLED_IDS, PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { Test } from '@nestjs/testing';
import {
  DeviceSecretActorType,
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  DeviceSecretPurpose,
  JobType,
  LifecycleJobPhase,
  RequestSource,
  ServerLifecycleStatus,
} from '@repo/database';
import { DeviceTelemetrySync, LifecycleJobRecord, SYSTEM_JOB_SAGAS } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { SAGA_PLAN_STEP_NAME } from '@repo/utils';
import { Buffer } from 'node:buffer';
import { REDIS_CLIENT, REDIS_CONFIG } from 'src/common/redis';
import { SealedEnvelopeService } from 'src/crypto/sealed-envelope.service';
import { DeviceSecretAuditService } from 'src/device-secret/device-secret-audit.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { LifecycleInboundService } from 'src/lifecycle/inbound/lifecycle-inbound.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZoneCryptoConfig } from 'src/zone-crypto/zone-crypto.config';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { LiveAgentAlertService } from '../../live-agent/live-agent-alert.service';
import { PluginZctrlResultRouter } from '../../plugin-sagas/plugin-zctrl-result-router';
import { type ResultCorrelationMode } from '../result-correlation';
import { ZctrlResultsConsumer, type ProcessableJob } from '../zctrl-results.consumer';
import { stubCorrelationMode, TestableConsumer, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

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

const ZONE_A = '00000000-0000-0000-0000-00000000000a';
const ZONE_B = '00000000-0000-0000-0000-00000000000b';
const ZONE_C = '00000000-0000-0000-0000-00000000000c';
const DEVICE = '550e8400-e29b-41d4-a716-446655440001';
const PLAN = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const ENRICHMENT_PLAN = '9b2f4a52-0c7e-4f43-9d0a-3c4d6c1a2b3e';
const REQUEST = 'req-1';
const ENRICHMENT_SAGA = SYSTEM_JOB_SAGAS[JobType.Enrichment];

interface DeviceRow {
  id: string;
  zoneId: string | null;
  deletedAt: Date | null;
}

function enrichmentJob(zoneId: string): LifecycleJobRecord {
  return LifecycleJobRecord.build({
    id: ENRICHMENT_PLAN,
    jobType: JobType.Enrichment,
    phase: LifecycleJobPhase.DISPATCHED,
    deviceId: null,
    deploymentId: null,
    organizationId: null,
    performedBy: null,
    source: RequestSource.SYSTEM,
    payload: { source: 'manual', zoneId },
  });
}

function completed(senderZone: string, sagaName: string, data: Record<string, unknown> = {}): ProcessableJob {
  return {
    id: 'c1',
    name: 'job.completed',
    data: {
      plan_id: PLAN,
      device_id: DEVICE,
      zone_prefix: senderZone,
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

function stepResult(senderZone: string, data: Record<string, unknown>): ProcessableJob {
  return {
    id: 'r1',
    name: 'job.result',
    data: {
      plan_id: PLAN,
      step_name: 'power_off',
      status: 'running',
      device_id: DEVICE,
      zone_prefix: senderZone,
      event_type: 'stage_changed',
      action_type: 'power_off',
      result: null,
      error: null,
      attempt: 0,
      metadata: null,
      timestamp: Date.now(),
      ...data,
    },
  };
}

function planFailed(senderZone: string): ProcessableJob {
  return stepResult(senderZone, {
    action_type: 'provision',
    step_name: SAGA_PLAN_STEP_NAME,
    status: 'failed',
    event_type: 'job_failed',
    error: { message: 'boom' },
  });
}

function deviceHealth(senderZone: string): ProcessableJob {
  return {
    id: 'h1',
    name: 'device_health',
    data: { job_id: 'health-1', device_id: DEVICE, zone_prefix: senderZone, powered_on: false },
  };
}

function revealed(senderZone: string): ProcessableJob {
  return {
    id: 's1',
    name: 'secret.revealed',
    data: { zone_prefix: senderZone, request_id: REQUEST, device_id: DEVICE, secret: { user: 'admin', pass: 'p' } },
  };
}

describe('ZctrlResultsConsumer — device ownership', () => {
  let consumer: TestableConsumer;
  let devices: Map<string, DeviceRow>;
  let deviceFindUnique: Mock;
  let jobFindUnique: Mock;
  let serverUpdateMany: Mock;
  let serverCreateMany: Mock;
  let healthCreate: Mock;
  let requestFindFirst: Mock;
  let findByIdUnscoped: ReturnType<typeof vi.spyOn>;
  let applyStepResult: Mock;
  let applyJobCompleted: Mock;
  let revokeTokens: Mock;
  let jobLogWrite: Mock;
  let storeScanResult: Mock;
  let onStepFailed: Mock;
  let auditRecord: Mock;
  let redisSet: Mock;
  let isZoneEnrolled: Mock;
  let openZctrlToHub: Mock;

  async function buildConsumer(mode: ResultCorrelationMode = 'observe'): Promise<void> {
    stubCorrelationMode(mode);
    counterAdd.mockClear();
    devices = new Map([[DEVICE, { id: DEVICE, zoneId: ZONE_B, deletedAt: null }]]);
    deviceFindUnique = vi.fn(async ({ where }: { where: { id: string; deletedAt?: null } }) => {
      const row = devices.get(where.id);
      if (!row || (where.deletedAt === null && row.deletedAt !== null)) return null;
      return { ...row, supplierId: null, lastJobId: null, server: null };
    });
    jobFindUnique = vi.fn().mockResolvedValue(null);
    serverUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    serverCreateMany = vi.fn().mockResolvedValue({ count: 0 });
    healthCreate = vi.fn().mockResolvedValue({ id: 'health-1', testedAt: new Date(0) });
    requestFindFirst = vi.fn().mockResolvedValue({
      purpose: DeviceSecretPurpose.BMC,
      kind: DeviceSecretKind.USER,
      version: 4,
      payload: { zoneId: ZONE_B },
    });
    findByIdUnscoped = vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValue(null);
    applyStepResult = vi.fn().mockResolvedValue(false);
    applyJobCompleted = vi.fn().mockResolvedValue(false);
    revokeTokens = vi.fn().mockResolvedValue(undefined);
    jobLogWrite = vi.fn().mockResolvedValue(undefined);
    storeScanResult = vi.fn().mockResolvedValue(undefined);
    onStepFailed = vi.fn().mockResolvedValue(undefined);
    auditRecord = vi.fn().mockResolvedValue(undefined);
    redisSet = vi.fn().mockResolvedValue('OK');
    isZoneEnrolled = vi.fn().mockResolvedValue(false);
    openZctrlToHub = vi.fn();

    const module = await Test.createTestingModule({
      providers: [
        zctrlQueueServiceProvider(),
        { provide: ZctrlResultsConsumer, useClass: TestableConsumer },
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: JobLogWriterService, useValue: { write: jobLogWrite } },
        { provide: SealedEnvelopeService, useValue: { isZoneEnrolled, openZctrlToHub } },
        {
          provide: PrismaClient,
          useValue: {
            device: { findUnique: deviceFindUnique, update: vi.fn().mockResolvedValue({}) },
            server: {
              findUnique: vi.fn().mockResolvedValue({ lifecycleStatus: ServerLifecycleStatus.PROVISIONED }),
              updateMany: serverUpdateMany,
              createMany: serverCreateMany,
              count: vi.fn().mockResolvedValue(0),
            },
            job: { findUnique: jobFindUnique, updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
            lifecycleJob: { findUnique: vi.fn().mockResolvedValue(null) },
            deployment: { findFirst: vi.fn().mockResolvedValue(null) },
            deviceHealthCheck: { create: healthCreate },
            deviceSecretAuditEvent: { findFirst: requestFindFirst },
          },
        },
        {
          provide: REDIS_CONFIG,
          useValue: { host: 'localhost', port: 6379, password: '', tls: false, url: '', username: '' },
        },
        { provide: REDIS_CLIENT, useValue: { set: redisSet, get: vi.fn(), del: vi.fn() } },
        {
          provide: ZoneCryptoConfig,
          useValue: { privateKey: Buffer.from('0123456789abcdef0123456789abcdef', 'utf8') },
        },
        { provide: ZctrlNetworkScanService, useValue: { storeScanResult, storeScanProgress: vi.fn() } },
        {
          provide: QualifyOrchestrationService,
          useValue: { isQualifyDevice: vi.fn().mockResolvedValue(false), handleQualifyFailure: vi.fn() },
        },
        { provide: DeviceTokensService, useValue: { revokeHydraOsLiveTokensForDevice: revokeTokens } },
        { provide: RedisPubSubService, useValue: { publish: vi.fn().mockResolvedValue(undefined) } },
        {
          provide: LifecycleInboundService,
          useValue: { applyStepResult, applyJobCompleted, applyPhoneHome: vi.fn() },
        },
        { provide: DeviceRecordPublisher, useValue: { republishBestEffort: vi.fn().mockResolvedValue(undefined) } },
        { provide: DeviceSecretAuditService, useValue: { record: auditRecord } },
        { provide: LiveAgentAlertService, useValue: { onStepFailed, recordSession: vi.fn() } },
        { provide: PluginZctrlResultRouter, useValue: null },
        { provide: PLUGIN_ENABLED_IDS, useValue: null },
        { provide: PLUGIN_EVENT_BUS, useValue: null },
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
    })
      .useMocker(() => ({}))
      .compile();

    consumer = module.get(ZctrlResultsConsumer);
  }

  function rejections(reason: string): number {
    return counterAdd.mock.calls.filter(
      ([name, , attributes]) => name === 'brokkr.bridge_results.rejected' && attributes?.reason === reason,
    ).length;
  }

  function expectOutcome(kind: string, outcome: 'ok' | 'error'): void {
    expect(counterAdd).toHaveBeenCalledWith('brokkr.bridge_results.processed', 1, { kind, outcome });
  }

  function expectNoServerWrite(): void {
    expect(serverUpdateMany).not.toHaveBeenCalled();
    expect(serverCreateMany).not.toHaveBeenCalled();
  }

  function expectDeprovisionRefused(): void {
    expectNoServerWrite();
    expect(revokeTokens).not.toHaveBeenCalled();
    expect(applyJobCompleted).not.toHaveBeenCalled();
    expect(jobLogWrite).not.toHaveBeenCalled();
    expect(rejections('device_zone_mismatch')).toBe(1);
    expectOutcome('job.completed', 'error');
  }

  function expectDeprovisionApplied(): void {
    expect(revokeTokens).toHaveBeenCalledOnce();
    expect(serverUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.INVENTORY } }),
    );
    expect(rejections('device_zone_mismatch')).toBe(0);
    expectOutcome('job.completed', 'ok');
  }

  beforeEach(() => buildConsumer());

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  describe('job.completed', () => {
    it('refuses a deprovision completion from another zone in observe mode with no job row', async () => {
      await consumer.invoke(completed(ZONE_A, 'deprovision'));

      expectDeprovisionRefused();
    });

    it('refuses a deprovision completion from another zone in enforce mode with a job row of the device', async () => {
      await buildConsumer('enforce');
      jobFindUnique.mockResolvedValue({ deviceId: DEVICE });

      await consumer.invoke(completed(ZONE_A, 'deprovision'));

      expectDeprovisionRefused();
    });

    it.each<ResultCorrelationMode>(['observe', 'enforce'])(
      'applies a deprovision completion from the owning zone in %s mode',
      async (mode) => {
        await buildConsumer(mode);
        jobFindUnique.mockResolvedValue({ deviceId: DEVICE });

        await consumer.invoke(completed(ZONE_B, 'deprovision'));

        expectDeprovisionApplied();
        expect(jobLogWrite).toHaveBeenCalledWith(ZONE_B, PLAN, 'info', expect.any(String), 'ZctrlResultsConsumer');
      },
    );

    it('refuses a completion for a device that has no zone', async () => {
      devices.set(DEVICE, { id: DEVICE, zoneId: null, deletedAt: null });

      await consumer.invoke(completed(ZONE_A, 'deprovision'));

      expectDeprovisionRefused();
    });

    it('refuses a completion from another zone for a soft-deleted device', async () => {
      devices.set(DEVICE, { id: DEVICE, zoneId: ZONE_B, deletedAt: new Date(0) });

      await consumer.invoke(completed(ZONE_A, 'deprovision'));

      expectDeprovisionRefused();
    });

    it('drops a completion from the owning zone for a soft-deleted device without counting a refusal', async () => {
      devices.set(DEVICE, { id: DEVICE, zoneId: ZONE_B, deletedAt: new Date(0) });

      await consumer.invoke(completed(ZONE_B, 'deprovision'));

      expectNoServerWrite();
      expect(revokeTokens).not.toHaveBeenCalled();
      expect(rejections('device_zone_mismatch')).toBe(0);
      expectOutcome('job.completed', 'ok');
    });

    it('refuses the old zone and applies the new zone after a device moves zone', async () => {
      devices.set(DEVICE, { id: DEVICE, zoneId: ZONE_C, deletedAt: null });
      jobFindUnique.mockResolvedValue({ deviceId: DEVICE });

      await consumer.invoke(completed(ZONE_B, 'deprovision'));

      expectDeprovisionRefused();
      counterAdd.mockClear();

      await consumer.invoke(completed(ZONE_C, 'deprovision'));

      expectDeprovisionApplied();
    });

    it('fails the job and applies nothing when the device lookup fails', async () => {
      deviceFindUnique.mockRejectedValueOnce(new Error('db down'));

      await expect(consumer.invoke(completed(ZONE_B, 'deprovision'))).rejects.toThrow('db down');

      expectNoServerWrite();
      expect(revokeTokens).not.toHaveBeenCalled();
      expect(applyJobCompleted).not.toHaveBeenCalled();
      expect(jobLogWrite).not.toHaveBeenCalled();
    });
  });

  describe('completions that return before the device load', () => {
    it.each(['network_scan', 'agent_revoke', 'plugin:ufm:ib_partition_apply'])(
      'does not refuse a %s completion that carries a device of another zone and writes no line in that zone',
      async (sagaName) => {
        jobFindUnique.mockResolvedValue({ deviceId: DEVICE });

        await consumer.invoke(completed(ZONE_A, sagaName));

        expect(rejections('device_zone_mismatch')).toBe(0);
        expectOutcome('job.completed', 'ok');
        expect(jobLogWrite).not.toHaveBeenCalledWith(
          ZONE_B,
          expect.anything(),
          expect.anything(),
          expect.anything(),
          expect.anything(),
        );
      },
    );

    it('still stores the failure of a failed network_scan completion', async () => {
      await consumer.invoke(completed(ZONE_A, 'network_scan', { status: 'failed', error: { message: 'no route' } }));

      expect(storeScanResult).toHaveBeenCalledWith(PLAN, 'failed', undefined, 'no route');
      expect(rejections('device_zone_mismatch')).toBe(0);
    });
  });

  describe('job.result', () => {
    beforeEach(() => {
      jobFindUnique.mockResolvedValue({ deviceId: DEVICE });
    });

    it('refuses a power stage change from another zone', async () => {
      await consumer.invoke(stepResult(ZONE_A, {}));

      expectNoServerWrite();
      expect(applyStepResult).not.toHaveBeenCalled();
      expect(jobLogWrite).not.toHaveBeenCalled();
      expect(rejections('device_zone_mismatch')).toBe(1);
      expectOutcome('job.result', 'error');
    });

    it('refuses a provision failure from another zone', async () => {
      await consumer.invoke(planFailed(ZONE_A));

      expectNoServerWrite();
      expect(applyStepResult).not.toHaveBeenCalled();
      expect(jobLogWrite).not.toHaveBeenCalled();
      expect(onStepFailed).not.toHaveBeenCalled();
      expect(rejections('device_zone_mismatch')).toBe(1);
      expectOutcome('job.result', 'error');
    });

    it('refuses a result from another zone for a soft-deleted device', async () => {
      devices.set(DEVICE, { id: DEVICE, zoneId: ZONE_B, deletedAt: new Date(0) });

      await consumer.invoke(planFailed(ZONE_A));

      expect(jobLogWrite).not.toHaveBeenCalled();
      expect(onStepFailed).not.toHaveBeenCalled();
      expect(rejections('device_zone_mismatch')).toBe(1);
    });

    it('applies a power stage change from the owning zone', async () => {
      await consumer.invoke(stepResult(ZONE_B, {}));

      expect(serverUpdateMany).toHaveBeenCalledOnce();
      expect(jobLogWrite).toHaveBeenCalledWith(ZONE_B, PLAN, 'info', 'Step power_off: running', 'ZctrlResultsConsumer');
      expect(rejections('device_zone_mismatch')).toBe(0);
      expectOutcome('job.result', 'ok');
    });

    it('applies a provision failure from the owning zone', async () => {
      await consumer.invoke(planFailed(ZONE_B));

      expect(serverUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { lifecycleStatus: ServerLifecycleStatus.FAILED } }),
      );
      expect(onStepFailed).toHaveBeenCalledOnce();
      expectOutcome('job.result', 'ok');
    });

    it('fails the job and applies nothing when the device lookup fails', async () => {
      deviceFindUnique.mockRejectedValueOnce(new Error('db down'));

      await expect(consumer.invoke(planFailed(ZONE_B))).rejects.toThrow('db down');

      expectNoServerWrite();
      expect(applyStepResult).not.toHaveBeenCalled();
      expect(jobLogWrite).not.toHaveBeenCalled();
      expect(onStepFailed).not.toHaveBeenCalled();
    });
  });

  describe('device_health', () => {
    it.each<ResultCorrelationMode>(['observe', 'enforce'])(
      'refuses a health result from another zone in %s mode',
      async (mode) => {
        await buildConsumer(mode);

        await consumer.invoke(deviceHealth(ZONE_A));

        expect(healthCreate).not.toHaveBeenCalled();
        expectNoServerWrite();
        expect(rejections('device_zone_mismatch')).toBe(1);
        expectOutcome('device_health', 'error');
      },
    );

    it('stores a health result from the owning zone', async () => {
      await consumer.invoke(deviceHealth(ZONE_B));

      expect(healthCreate).toHaveBeenCalledOnce();
      expect(serverUpdateMany).toHaveBeenCalledOnce();
      expect(rejections('device_zone_mismatch')).toBe(0);
      expectOutcome('device_health', 'ok');
    });

    it('stores nothing and reports an error when the device lookup fails', async () => {
      deviceFindUnique.mockRejectedValueOnce(new Error('db down'));

      await consumer.invoke(deviceHealth(ZONE_B));

      expect(healthCreate).not.toHaveBeenCalled();
      expectNoServerWrite();
      expectOutcome('device_health', 'error');
    });
  });

  describe('results that name no device row', () => {
    beforeEach(() => {
      findByIdUnscoped.mockImplementation(async (id: string) =>
        id === ENRICHMENT_PLAN ? enrichmentJob(ZONE_B) : null,
      );
    });

    it.each([
      ['the plan id', ENRICHMENT_PLAN],
      ['the zone id', ZONE_B],
    ])('settles a system saga whose device slot carries %s', async (_label, deviceSlot) => {
      await consumer.invoke(completed(ZONE_B, ENRICHMENT_SAGA, { plan_id: ENRICHMENT_PLAN, device_id: deviceSlot }));

      expect(applyJobCompleted).toHaveBeenCalledOnce();
      expect(rejections('device_zone_mismatch')).toBe(0);
      expectOutcome('job.completed', 'ok');
    });

    it('accepts the BMC credential check that runs before a device exists', async () => {
      await consumer.invoke(completed(ZONE_A, 'power_status', { plan_id: PLAN, device_id: PLAN }));

      expect(rejections('device_zone_mismatch')).toBe(0);
      expectOutcome('job.completed', 'ok');
    });

    const systemJobMessages: [string, (senderZone: string) => ProcessableJob][] = [
      [
        'a network_scan completion',
        (senderZone) =>
          completed(senderZone, 'network_scan', { plan_id: ENRICHMENT_PLAN, device_id: ENRICHMENT_PLAN }),
      ],
      [
        'a step result',
        (senderZone) =>
          stepResult(senderZone, {
            plan_id: ENRICHMENT_PLAN,
            device_id: ENRICHMENT_PLAN,
            action_type: 'network_scan',
            step_name: 'scan',
            status: 'complete',
          }),
      ],
    ];

    it.each(systemJobMessages)(
      'writes no job log line for %s that another zone sends for a system job',
      async (_label, message) => {
        await consumer.invoke(message(ZONE_A));

        expect(jobLogWrite).not.toHaveBeenCalled();
        expectOutcome(message(ZONE_A).name, 'ok');
      },
    );

    it.each(systemJobMessages)('writes the job log line for %s that its own zone sends', async (_label, message) => {
      await consumer.invoke(message(ZONE_B));

      expect(jobLogWrite).toHaveBeenCalledOnce();
      expect(jobLogWrite).toHaveBeenCalledWith(
        ZONE_B,
        ENRICHMENT_PLAN,
        'info',
        expect.any(String),
        'ZctrlResultsConsumer',
      );
    });
  });

  describe('secret.revealed', () => {
    function sealedReply(body: Record<string, unknown>, senderZone: string): ProcessableJob {
      openZctrlToHub.mockResolvedValue({ zoneId: senderZone, plaintext: Buffer.from(JSON.stringify(body)) });
      return { id: 's1', name: 'secret.revealed', data: { envelope_v: 1 } };
    }

    function expectRevealRefused(): void {
      expect(redisSet).not.toHaveBeenCalled();
      expect(auditRecord).not.toHaveBeenCalled();
      expect(rejections('reveal_request_mismatch')).toBe(1);
      expectOutcome('secret.revealed', 'error');
    }

    it('refuses a reply from a zone other than the one the request was sent to', async () => {
      await consumer.invoke(revealed(ZONE_A));

      expectRevealRefused();
    });

    it('refuses a reply from the owning zone when no request row exists', async () => {
      requestFindFirst.mockResolvedValue(null);

      await consumer.invoke(revealed(ZONE_B));

      expectRevealRefused();
    });

    it('refuses a sealed reply that carries no zone_prefix', async () => {
      await consumer.invoke(
        sealedReply({ request_id: REQUEST, device_id: DEVICE, secret: { user: 'admin', pass: 'p' } }, ZONE_B),
      );

      expectRevealRefused();
    });

    it('stashes and audits a reply from the asked zone even when the device row names another zone, a state the DeviceSecret foreign key makes unreachable in a real database', async () => {
      devices.set(DEVICE, { id: DEVICE, zoneId: ZONE_C, deletedAt: null });

      await consumer.invoke(revealed(ZONE_B));

      expect(redisSet).toHaveBeenCalledOnce();
      expect(requestFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { deviceId: DEVICE, requestId: REQUEST, event: DeviceSecretAuditEventType.REVEAL_REQUESTED },
        }),
      );
      expect(auditRecord).toHaveBeenCalledOnce();
      expect(auditRecord).toHaveBeenCalledWith({
        deviceId: DEVICE,
        event: DeviceSecretAuditEventType.REVEAL_DELIVERED,
        purpose: DeviceSecretPurpose.BMC,
        kind: DeviceSecretKind.USER,
        version: 4,
        requestId: REQUEST,
        actor: { type: DeviceSecretActorType.BRIDGE, id: ZONE_B },
      });
      expect(rejections('reveal_request_mismatch')).toBe(0);
      expectOutcome('secret.revealed', 'ok');
    });

    it('fails the job and stashes nothing when the request lookup fails', async () => {
      requestFindFirst.mockRejectedValueOnce(new Error('db down'));

      await expect(consumer.invoke(revealed(ZONE_B))).rejects.toThrow('db down');

      expect(redisSet).not.toHaveBeenCalled();
      expect(auditRecord).not.toHaveBeenCalled();
    });

    it('still stashes the reply of an enrolled zone for its own zone secret', async () => {
      isZoneEnrolled.mockResolvedValue(true);
      requestFindFirst.mockResolvedValue({ zoneSecretPurpose: 'SNMP_DEFAULT', kind: DeviceSecretKind.USER, version: 2 });

      await consumer.invoke(
        sealedReply(
          { zone_prefix: ZONE_B, request_id: REQUEST, device_id: `zone-${ZONE_B}`, secret: { community: 'c' } },
          ZONE_B,
        ),
      );

      expect(redisSet).toHaveBeenCalledOnce();
      expect(auditRecord).toHaveBeenCalledWith(
        expect.objectContaining({ zoneId: ZONE_B, event: DeviceSecretAuditEventType.REVEAL_DELIVERED }),
      );
      expect(rejections('reveal_request_mismatch')).toBe(0);
    });
  });
});
