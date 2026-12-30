import { Test, TestingModule } from '@nestjs/testing';
import { createPrismaClient, DeviceRole, DeviceStatus, Prisma, type PrismaClient as DbClient } from '@repo/database';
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
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { DiscoveryIngressService } from '../../discovery/discovery-ingress.service';
import { JobLogWriterService } from '../../job-logs/job-log-writer.service';
import { ZctrlCommissioningService } from '../../lifecycle/commissioning.service';
import { ZctrlNetworkScanService } from '../../lifecycle/network-scan.service';
import { QualifyOrchestrationService } from '../../lifecycle/qualify-orchestration.service';
import { RenderRequestDispatcher } from '../../render-request/render-request-dispatcher.service';
import type { ProcessableJob } from '../zctrl-results.consumer';
import { createFreshDatabase, type FreshDatabase } from '../../../__test__/fresh-database';
import { TestableConsumer, zctrlQueueServiceProvider } from './zctrl-results-test-helpers';

// Two deliveries of one health run, driven through the consumer against migrated Postgres, leave one row and one event.
describe('device health run dedup (real migrated Postgres)', () => {
  let database: FreshDatabase | undefined;
  let prisma: DbClient;
  let consumer: TestableConsumer;
  let deviceId: string;
  let zoneId: string;
  const publish = vi.fn().mockResolvedValue(undefined);
  const applyJobCompleted = vi.fn().mockResolvedValue(false);

  const healthJob = (jobId: string): ProcessableJob => ({
    id: jobId,
    name: 'device_health',
    data: { job_id: jobId, device_id: deviceId, zone_prefix: zoneId, powered_on: true },
  });
  const rowsFor = (jobId: string | null) => prisma.deviceHealthCheck.count({ where: { deviceId, jobId } });

  beforeAll(async () => {
    database = await createFreshDatabase('hydraos_health_run_dedup');
    prisma = createPrismaClient({ connectionString: database.url });

    const org = await prisma.organization.create({ data: { name: 'health-org', tenantType: 'SupplyCustomer' } });
    const zone = await prisma.zone.create({ data: { name: 'health-zone', organizationId: org.id } });
    zoneId = zone.id;
    const device = await prisma.device.create({
      data: {
        name: 'aabbccddee10',
        supplierId: org.id,
        zoneId,
        role: DeviceRole.Server,
        status: DeviceStatus.ACTIVE,
      },
    });
    deviceId = device.id;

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
  }, 180_000);

  afterAll(async () => {
    await prisma?.$disconnect();
    await database?.drop();
  }, 60_000);

  it('leaves one row and one event when the same run is delivered twice', async () => {
    await consumer.invoke(healthJob('health-run-1'));
    await consumer.invoke(healthJob('health-run-1'));

    expect(await rowsFor('health-run-1')).toBe(1);
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('records a separate row for each distinct run', async () => {
    await consumer.invoke(healthJob('health-run-2'));
    await consumer.invoke(healthJob('health-run-3'));

    expect(await rowsFor('health-run-2')).toBe(1);
    expect(await rowsFor('health-run-3')).toBe(1);
  });

  it('rejects a second row with the same device and run with a unique violation', async () => {
    await prisma.deviceHealthCheck.create({ data: { deviceId, jobId: 'health-run-4' } });

    const error = await prisma.deviceHealthCheck.create({ data: { deviceId, jobId: 'health-run-4' } }).catch((e) => e);

    expect(error).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    expect(error.code).toBe('P2002');
  });

  it('keeps every row that carries no run id', async () => {
    await prisma.deviceHealthCheck.create({ data: { deviceId } });
    await prisma.deviceHealthCheck.create({ data: { deviceId } });

    expect(await rowsFor(null)).toBe(2);
  });
});
