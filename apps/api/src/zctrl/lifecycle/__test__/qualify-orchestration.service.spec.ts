import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { JobStatus, JobType, ServerLifecycleStatus, TeeCapability } from '@repo/database';
import { DeviceTelemetrySync, PHONE_HOME_OPERATION } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { REDIS_CLIENT } from 'src/common/redis';
import { PrismaClient } from 'src/prisma/prisma.client';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { ZctrlCommissioningService } from '../commissioning.service';
import { ZctrlDeprovisionService } from '../deprovision.service';
import { LifecyclePreparationService } from '../lifecycle-preparation.service';
import { QualifyOrchestrationService } from '../qualify-orchestration.service';

const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440099';
const ZONE_PREFIX = 'zone-1';
const JOB_ID = 'job-qualify-1';

describe('QualifyOrchestrationService', () => {
  let service: QualifyOrchestrationService;
  let qualifyLookup: Mock;
  let findUnique: Mock;
  let update: Mock;
  let updateMany: Mock;
  let serverCreateMany: Mock;
  let serverUpdateMany: Mock;
  let deploymentUpdateMany: Mock;
  let redisEval: Mock;
  let redisGet: Mock;
  let enqueueQualifyProvision: Mock;
  let prepareForDeprovision: Mock;
  let deprovisionDevice: Mock;
  let jobFindUnique: Mock;
  let jobCreate: Mock;
  let configGet: Mock;
  let persistPending: Mock;
  let republishBestEffort: Mock;

  beforeEach(async () => {
    qualifyLookup = vi.fn();
    findUnique = vi.fn();
    update = vi.fn().mockResolvedValue({});
    updateMany = vi.fn().mockResolvedValue({ count: 1 });
    serverCreateMany = vi.fn().mockResolvedValue({ count: 1 });
    serverUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
    deploymentUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
    redisEval = vi.fn().mockResolvedValue(1);
    redisGet = vi.fn().mockResolvedValue(null);
    enqueueQualifyProvision = vi.fn().mockResolvedValue({ success: true });
    prepareForDeprovision = vi.fn().mockResolvedValue(undefined);
    deprovisionDevice = vi.fn().mockResolvedValue({ success: true });
    jobFindUnique = vi.fn().mockResolvedValue(null);
    jobCreate = vi.fn().mockResolvedValue({});
    configGet = vi.fn().mockReturnValue(undefined);
    persistPending = vi.fn().mockResolvedValue(undefined);
    republishBestEffort = vi.fn().mockResolvedValue(undefined);

    const prisma = {
      device: {
        findUnique: vi.fn((args: { where: Record<string, unknown> }) =>
          'role' in args.where ? qualifyLookup(args) : findUnique(args),
        ),
        update,
        updateMany,
      },
      server: { createMany: serverCreateMany, updateMany: serverUpdateMany },
      deployment: { updateMany: deploymentUpdateMany },
      job: { findUnique: jobFindUnique, create: jobCreate },
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        QualifyOrchestrationService,
        { provide: PrismaClient, useValue: prisma as unknown as PrismaClient },
        { provide: ZctrlDeprovisionService, useValue: { deprovisionDevice } },
        { provide: ZctrlCommissioningService, useValue: { enqueueQualifyProvision } },
        { provide: LifecyclePreparationService, useValue: { prepareForDeprovision } },
        { provide: SanitizationReportService, useValue: { persistPending } },
        { provide: DeviceRecordPublisher, useValue: { republishBestEffort } },
        { provide: ConfigService, useValue: { get: configGet } },
        { provide: REDIS_CLIENT, useValue: { eval: redisEval, get: redisGet } },
        {
          provide: `LoggerService${QualifyOrchestrationService.name}`,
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

    service = module.get(QualifyOrchestrationService);
  });

  afterEach(() => vi.clearAllMocks());

  describe('isQualifyDevice', () => {
    it('returns true when a role=null, live device row exists', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      await expect(service.isQualifyDevice(DEVICE_ID)).resolves.toBe(true);
      expect(qualifyLookup).toHaveBeenCalledWith({
        where: { id: DEVICE_ID, role: null, deletedAt: null },
        select: { id: true },
      });
    });

    it('returns false when no matching device row exists', async () => {
      qualifyLookup.mockResolvedValueOnce(null);
      await expect(service.isQualifyDevice(DEVICE_ID)).resolves.toBe(false);
    });
  });

  describe('handleDiscoveryCompleteForCommission', () => {
    it('claims via create (first commission: no Server row) and enqueues qualify', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      serverUpdateMany.mockResolvedValueOnce({ count: 0 });
      serverCreateMany.mockResolvedValueOnce({ count: 1 });

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, null);

      expect(serverUpdateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_ID, lifecycleStatus: ServerLifecycleStatus.FAILED },
        data: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
      });
      expect(serverCreateMany).toHaveBeenCalledWith({
        data: { deviceId: DEVICE_ID, lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
        skipDuplicates: true,
      });
      expect(updateMany).toHaveBeenCalledWith({
        where: { id: DEVICE_ID, zoneId: null },
        data: { zoneId: ZONE_PREFIX },
      });
      expect(enqueueQualifyProvision).toHaveBeenCalledOnce();
      expect(enqueueQualifyProvision).toHaveBeenCalledWith(DEVICE_ID, expect.any(String));
    });

    it('leaves the server alone when another request took it before the qualify rental', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      serverUpdateMany.mockResolvedValueOnce({ count: 1 });
      enqueueQualifyProvision.mockResolvedValueOnce(null);

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, null);

      expect(enqueueQualifyProvision).toHaveBeenCalledOnce();
      expect(update.mock.calls.filter((c) => JSON.stringify(c[0]).includes('FAILED'))).toEqual([]);
    });

    it('copies the Commission job live OS onto the server row it creates', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      jobFindUnique.mockResolvedValueOnce({
        job: { zoneId: ZONE_PREFIX, bmcMacAddress: 'aa:bb:cc:dd:ee:ff', bmcIp: null, liveLayerId: 'layer-light' },
      });

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, null);

      expect(serverCreateMany).toHaveBeenCalledWith({
        data: { deviceId: DEVICE_ID, lifecycleStatus: ServerLifecycleStatus.PROVISIONING, liveLayerId: 'layer-light' },
        skipDuplicates: true,
      });
    });

    it('keeps the boot options that got the box through commissioning on the server row it creates', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      jobFindUnique.mockResolvedValueOnce({
        job: {
          zoneId: ZONE_PREFIX,
          bmcMacAddress: 'aa:bb:cc:dd:ee:ff',
          bmcIp: null,
          liveLayerId: null,
          ipxeBuildTarget: 'SNP',
          purgeTtys: true,
        },
      });

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, null);

      expect(serverCreateMany).toHaveBeenCalledWith({
        data: {
          deviceId: DEVICE_ID,
          lifecycleStatus: ServerLifecycleStatus.PROVISIONING,
          ipxeBuildTarget: 'SNP',
          purgeTtys: true,
        },
        skipDuplicates: true,
      });
    });

    it('writes the discovered server fields in the create claim', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      serverUpdateMany.mockResolvedValueOnce({ count: 0 });
      serverCreateMany.mockResolvedValueOnce({ count: 1 });
      const discovered = { storageLayouts: { configs: [], default: {} }, teeCapable: TeeCapability.FALSE };

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, discovered);

      expect(serverCreateMany).toHaveBeenCalledWith({
        data: { deviceId: DEVICE_ID, lifecycleStatus: ServerLifecycleStatus.PROVISIONING, ...discovered },
        skipDuplicates: true,
      });
      expect(enqueueQualifyProvision).toHaveBeenCalledWith(DEVICE_ID, expect.any(String));
    });

    it('re-claims a FAILED row without rewriting the discovered fields', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      serverUpdateMany.mockResolvedValueOnce({ count: 1 });

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, {
        teeCapable: TeeCapability.TRUE,
      });

      expect(serverUpdateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_ID, lifecycleStatus: ServerLifecycleStatus.FAILED },
        data: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
      });
      expect(serverCreateMany).not.toHaveBeenCalled();
    });

    it('re-claims a FAILED Server row on retry and enqueues qualify (no createMany)', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      serverUpdateMany.mockResolvedValueOnce({ count: 1 });

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, null);

      expect(serverUpdateMany).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_ID, lifecycleStatus: ServerLifecycleStatus.FAILED },
        data: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
      });
      expect(serverCreateMany).not.toHaveBeenCalled();
      expect(enqueueQualifyProvision).toHaveBeenCalledOnce();
    });

    it('does nothing when the device is not a qualify device (role != null)', async () => {
      qualifyLookup.mockResolvedValueOnce(null);

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, null);

      expect(serverUpdateMany).not.toHaveBeenCalled();
      expect(serverCreateMany).not.toHaveBeenCalled();
      expect(enqueueQualifyProvision).not.toHaveBeenCalled();
    });

    it('does NOT enqueue qualify when the claim is lost (device already mid-qualify)', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      serverUpdateMany.mockResolvedValueOnce({ count: 0 });
      serverCreateMany.mockResolvedValueOnce({ count: 0 });

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, null);

      expect(enqueueQualifyProvision).not.toHaveBeenCalled();
      expect(persistPending).not.toHaveBeenCalled();
    });

    it('persists the commission wipe report held for the device once its Server row is created', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      serverCreateMany.mockResolvedValueOnce({ count: 1 });

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, null);

      expect(persistPending).toHaveBeenCalledWith(DEVICE_ID);
      expect(serverCreateMany.mock.invocationCallOrder[0]).toBeLessThan(persistPending.mock.invocationCallOrder[0]);
    });

    it('still enqueues qualify when persisting the held reports fails', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      serverCreateMany.mockResolvedValueOnce({ count: 1 });
      persistPending.mockRejectedValueOnce(new Error('redis down'));

      await service.handleDiscoveryCompleteForCommission(DEVICE_ID, ZONE_PREFIX, JOB_ID, null);

      expect(enqueueQualifyProvision).toHaveBeenCalledOnce();
    });
  });

  describe('handleDiscoveryRunFailure', () => {
    it('marks FAILED when the device is not yet saga-driven (lifecycle null — commission-discovery phase)', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique.mockResolvedValue({ server: { lifecycleStatus: null } });

      await service.handleDiscoveryRunFailure(DEVICE_ID, 'discovery run failed');

      expect(update).toHaveBeenCalled();
      const failWrite = update.mock.calls.find((c) => JSON.stringify(c[0]).includes('FAILED'));
      expect(failWrite, 'expected a FAILED upsert').toBeTruthy();
    });

    it.each([
      ServerLifecycleStatus.PROVISIONING,
      ServerLifecycleStatus.PROVISIONED,
      ServerLifecycleStatus.DEPROVISIONING,
    ])('does NOT clobber an in-flight qualify device (lifecycle %s) — the saga owns failures', async (lc) => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique.mockResolvedValueOnce({ server: { lifecycleStatus: lc } });

      await service.handleDiscoveryRunFailure(DEVICE_ID, 'stray discovery run failed');

      const failWrite = update.mock.calls.find((c) => JSON.stringify(c[0]).includes('FAILED'));
      expect(failWrite).toBeFalsy();
    });
  });

  describe('handleDeviceProvisioned', () => {
    it('deprovisions when device is role=null and lifecycle is PROVISIONED', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique
        .mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONED } })
        .mockResolvedValue({ lastJobId: JOB_ID, zoneId: ZONE_PREFIX });

      await service.handleDeviceProvisioned(DEVICE_ID);

      expect(prepareForDeprovision).toHaveBeenCalledWith(DEVICE_ID, expect.any(String));
      expect(deprovisionDevice).toHaveBeenCalledWith(DEVICE_ID, expect.any(String));
    });

    it('records a Deprovision job under the plan id before the wipe is prepared and enqueued', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique
        .mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONED } })
        .mockResolvedValue({ lastJobId: JOB_ID, zoneId: ZONE_PREFIX });

      await service.handleDeviceProvisioned(DEVICE_ID);

      expect(jobCreate).toHaveBeenCalledExactlyOnceWith({
        data: {
          id: expect.any(String),
          jobType: JobType.Deprovision,
          device: { connect: { id: DEVICE_ID } },
          job: {},
          status: JobStatus.Completed,
        },
      });
      const planId = jobCreate.mock.calls[0][0].data.id;
      expect(prepareForDeprovision).toHaveBeenCalledWith(DEVICE_ID, planId);
      expect(deprovisionDevice).toHaveBeenCalledWith(DEVICE_ID, planId);
      expect(jobCreate.mock.invocationCallOrder[0]).toBeLessThan(prepareForDeprovision.mock.invocationCallOrder[0]);
      expect(jobCreate.mock.invocationCallOrder[0]).toBeLessThan(deprovisionDevice.mock.invocationCallOrder[0]);
    });

    it('fails the qualify without enqueuing the wipe when its job row cannot be written', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique
        .mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONED } })
        .mockResolvedValue({ lastJobId: JOB_ID, zoneId: ZONE_PREFIX });
      jobCreate.mockRejectedValueOnce(new Error('db down'));

      await service.handleDeviceProvisioned(DEVICE_ID);

      expect(prepareForDeprovision).not.toHaveBeenCalled();
      expect(deprovisionDevice).not.toHaveBeenCalled();
      expect(update).toHaveBeenCalledWith({
        where: { id: DEVICE_ID, deletedAt: null },
        data: {
          server: {
            upsert: {
              create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
              update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            },
          },
        },
      });
    });

    it('fails the qualify when the wipe saga cannot be enqueued after its job row is written', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique
        .mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONED } })
        .mockResolvedValue({ lastJobId: JOB_ID, zoneId: ZONE_PREFIX });
      deprovisionDevice.mockRejectedValueOnce(new Error('zone not enrolled'));

      await expect(service.handleDeviceProvisioned(DEVICE_ID)).resolves.toBeUndefined();

      expect(jobCreate).toHaveBeenCalledOnce();
      const planId = jobCreate.mock.calls[0][0].data.id;
      expect(prepareForDeprovision).toHaveBeenCalledWith(DEVICE_ID, planId);
      expect(deprovisionDevice).toHaveBeenCalledWith(DEVICE_ID, planId);
      expect(update).toHaveBeenCalledWith({
        where: { id: DEVICE_ID, deletedAt: null },
        data: {
          server: {
            upsert: {
              create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
              update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            },
          },
        },
      });
    });

    it('completes the phone_home step only from running and does NOT deprovision when the sweep already failed it', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique
        .mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING } })
        .mockResolvedValue({ lastJobId: JOB_ID, zoneId: ZONE_PREFIX });
      redisEval.mockResolvedValueOnce(0);

      await service.handleDeviceProvisioned(DEVICE_ID);

      const [, , , stepName, , status, , , , onlyFrom]: string[] = redisEval.mock.calls[0];
      expect(stepName).toBe('phone_home');
      expect(status).toBe('complete');
      expect(onlyFrom).toBe('running');
      expect(jobCreate).not.toHaveBeenCalled();
      expect(prepareForDeprovision).not.toHaveBeenCalled();
      expect(deprovisionDevice).not.toHaveBeenCalled();
    });

    it('still deprovisions when the phone_home step update throws', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique
        .mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING } })
        .mockResolvedValue({ lastJobId: JOB_ID, zoneId: ZONE_PREFIX });
      redisEval.mockRejectedValueOnce(new Error('redis down'));

      await service.handleDeviceProvisioned(DEVICE_ID);

      expect(prepareForDeprovision).toHaveBeenCalledWith(DEVICE_ID, expect.any(String));
    });

    it('does NOT deprovision when lifecycle is INVENTORY (done device re-PXE)', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique.mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.INVENTORY } });

      await service.handleDeviceProvisioned(DEVICE_ID);

      expect(jobCreate).not.toHaveBeenCalled();
      expect(prepareForDeprovision).not.toHaveBeenCalled();
      expect(deprovisionDevice).not.toHaveBeenCalled();
    });

    it('does nothing when the device is not a qualify device (role != null)', async () => {
      qualifyLookup.mockResolvedValue(null);

      await service.handleDeviceProvisioned(DEVICE_ID);

      expect(findUnique).not.toHaveBeenCalled();
      expect(jobCreate).not.toHaveBeenCalled();
      expect(deprovisionDevice).not.toHaveBeenCalled();
    });
  });

  describe('handleQualifyFailure', () => {
    it('does NOT mark FAILED when lifecycle is already INVENTORY (qualified)', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      findUnique.mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.INVENTORY } });

      await service.handleQualifyFailure(DEVICE_ID, 'late saga failure');

      expect(update).not.toHaveBeenCalled();
      expect(deploymentUpdateMany).not.toHaveBeenCalled();
    });

    it('upserts the Server to FAILED when not yet qualified (lifecycle PROVISIONING)', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      findUnique.mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING } });

      await service.handleQualifyFailure(DEVICE_ID, 'qualify failed');

      expect(update).toHaveBeenCalledWith({
        where: { id: DEVICE_ID, deletedAt: null },
        data: {
          server: {
            upsert: {
              create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
              update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
            },
          },
        },
      });
    });

    it('ends the boot intent of a failed run by a republish after the FAILED write', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      findUnique.mockResolvedValueOnce({ server: { lifecycleStatus: ServerLifecycleStatus.DEPROVISIONING } });

      await service.handleQualifyFailure(DEVICE_ID, 'wipe failed');

      expect(republishBestEffort).toHaveBeenCalledExactlyOnceWith(expect.anything(), DEVICE_ID, 'qualify failed');
      expect(update.mock.invocationCallOrder[0]).toBeLessThan(republishBestEffort.mock.invocationCallOrder[0]);
    });

    it('upserts (create path) to FAILED when the device has no Server row', async () => {
      qualifyLookup.mockResolvedValueOnce({ id: DEVICE_ID });
      findUnique.mockResolvedValueOnce({ server: null });

      await service.handleQualifyFailure(DEVICE_ID, 'enqueue failed');

      expect(persistPending).toHaveBeenCalledWith(DEVICE_ID);
      expect(update.mock.invocationCallOrder[0]).toBeLessThan(persistPending.mock.invocationCallOrder[0]);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            server: {
              upsert: {
                create: { lifecycleStatus: ServerLifecycleStatus.FAILED },
                update: { lifecycleStatus: ServerLifecycleStatus.FAILED },
              },
            },
          },
        }),
      );
    });

    it('does nothing when the device is not a qualify device (role != null)', async () => {
      qualifyLookup.mockResolvedValueOnce(null);

      await service.handleQualifyFailure(DEVICE_ID, 'whatever');

      expect(findUnique).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });
  });

  describe('setPhoneHomeRunning', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-09-23T21:20:35.000Z'));
    });

    afterEach(() => vi.useRealTimers());

    it('appends a running phone_home step carrying a 30 minute deadline by default', async () => {
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });

      await expect(service.setPhoneHomeRunning(DEVICE_ID, JOB_ID)).resolves.toBe(true);

      expect(redisEval).toHaveBeenCalledOnce();
      const [, , key, stepName, operation, status, , result, , onlyFrom]: string[] = redisEval.mock.calls[0];
      expect(key).toBe(`${ZONE_PREFIX}:bridge:jobs:plan:${JOB_ID}`);
      expect(stepName).toBe('phone_home');
      expect(operation).toBe(PHONE_HOME_OPERATION);
      expect(status).toBe('running');
      expect(JSON.parse(result)).toEqual({ deadline_at_ms: Date.now() + 1_800_000, budget_ms: 1_800_000 });
      expect(onlyFrom).toBe('absent');
    });

    it('resolves false when the plan already carries a phone_home step', async () => {
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });
      redisEval.mockResolvedValueOnce(0);

      await expect(service.setPhoneHomeRunning(DEVICE_ID, JOB_ID)).resolves.toBe(false);
    });

    it('swallows a redis failure so the provision completion still settles', async () => {
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });
      redisEval.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.setPhoneHomeRunning(DEVICE_ID, JOB_ID)).resolves.toBe(true);
    });

    it('takes the budget from QUALIFY_PHONE_HOME_WAIT_SECONDS', async () => {
      configGet.mockImplementation((name: string) => (name === 'QUALIFY_PHONE_HOME_WAIT_SECONDS' ? '60' : undefined));
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });

      await service.setPhoneHomeRunning(DEVICE_ID, JOB_ID);

      const result: string = redisEval.mock.calls[0][7];
      expect(JSON.parse(result)).toEqual({ deadline_at_ms: Date.now() + 60_000, budget_ms: 60_000 });
    });

    it('falls back to the default budget when the env value is not a positive number', async () => {
      configGet.mockImplementation((name: string) => (name === 'QUALIFY_PHONE_HOME_WAIT_SECONDS' ? 'soon' : undefined));
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });

      await service.setPhoneHomeRunning(DEVICE_ID, JOB_ID);

      const result: string = redisEval.mock.calls[0][7];
      expect(JSON.parse(result).budget_ms).toBe(1_800_000);
    });
  });

  describe('setPhoneHomeFailed', () => {
    it('marks the phone_home step failed with the reason as its error text', async () => {
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });
      const reason = 'ONB-02 The installed OS never phoned home within 30m 0s';

      await expect(service.setPhoneHomeFailed(DEVICE_ID, JOB_ID, reason)).resolves.toBe(true);

      const [, , , stepName, , status, , result, error, onlyFrom]: string[] = redisEval.mock.calls[0];
      expect(stepName).toBe('phone_home');
      expect(status).toBe('failed');
      expect(result).toBe('');
      expect(error).toBe(reason);
      expect(onlyFrom).toBe('running');
    });

    it('writes the structured failure into the step result when the caller hands one over', async () => {
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });
      const failure = {
        deadline_at_ms: 1_000,
        budget_ms: 1_800_000,
        reason: { code: 'ONB-02', stage: null, detail: 'The installed OS never phoned home within 30m 0s' },
      };

      await expect(service.setPhoneHomeFailed(DEVICE_ID, JOB_ID, 'ONB-02 expired', failure)).resolves.toBe(true);

      const [, , , , , , , result]: string[] = redisEval.mock.calls[0];
      expect(JSON.parse(result)).toEqual(failure);
    });

    it('resolves false when the step already left running', async () => {
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });
      redisEval.mockResolvedValueOnce(0);

      await expect(service.setPhoneHomeFailed(DEVICE_ID, JOB_ID, 'ONB-02 expired')).resolves.toBe(false);
    });

    it('resolves true when the plan is gone', async () => {
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });
      redisEval.mockResolvedValueOnce(null);

      await expect(service.setPhoneHomeFailed(DEVICE_ID, JOB_ID, 'ONB-02 expired')).resolves.toBe(true);
    });

    it('propagates a redis failure so the sweeper retries on its next tick', async () => {
      findUnique.mockResolvedValueOnce({ zoneId: ZONE_PREFIX });
      redisEval.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.setPhoneHomeFailed(DEVICE_ID, JOB_ID, 'ONB-02 expired')).rejects.toThrow('redis down');
    });
  });

  describe('promoteQualifyDevice', () => {
    it('promotes (Server -> INVENTORY) when lifecycle is DEPROVISIONING', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique
        .mockResolvedValueOnce({
          id: DEVICE_ID,
          lastJobId: JOB_ID,
          server: { lifecycleStatus: ServerLifecycleStatus.DEPROVISIONING },
        })
        .mockResolvedValue({ zoneId: ZONE_PREFIX });

      await service.promoteQualifyDevice(DEVICE_ID);

      expect(update).toHaveBeenCalledWith({
        where: { id: DEVICE_ID },
        data: {
          lastJobId: JOB_ID,
          server: { update: { lifecycleStatus: ServerLifecycleStatus.INVENTORY } },
        },
      });
    });

    it('ends the boot intent of the wipe by a republish after the INVENTORY write', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique
        .mockResolvedValueOnce({
          id: DEVICE_ID,
          lastJobId: JOB_ID,
          server: { lifecycleStatus: ServerLifecycleStatus.DEPROVISIONING },
        })
        .mockResolvedValue({ zoneId: ZONE_PREFIX });

      await service.promoteQualifyDevice(DEVICE_ID);

      expect(republishBestEffort).toHaveBeenCalledExactlyOnceWith(
        expect.anything(),
        DEVICE_ID,
        'qualify promotion',
        JOB_ID,
      );
      expect(update.mock.invocationCallOrder[0]).toBeLessThan(republishBestEffort.mock.invocationCallOrder[0]);
    });

    it('keeps the promotion when the step annotation cannot be written', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique
        .mockResolvedValueOnce({
          id: DEVICE_ID,
          lastJobId: JOB_ID,
          server: { lifecycleStatus: ServerLifecycleStatus.DEPROVISIONING },
        })
        .mockResolvedValue({ zoneId: ZONE_PREFIX });
      redisEval.mockRejectedValue(new Error('redis down'));

      await service.promoteQualifyDevice(DEVICE_ID);

      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith({
        where: { id: DEVICE_ID },
        data: {
          lastJobId: JOB_ID,
          server: { update: { lifecycleStatus: ServerLifecycleStatus.INVENTORY } },
        },
      });
    });

    it('is a no-op when lifecycle is not DEPROVISIONING (e.g. PROVISIONING)', async () => {
      qualifyLookup.mockResolvedValue({ id: DEVICE_ID });
      findUnique.mockResolvedValueOnce({
        id: DEVICE_ID,
        lastJobId: JOB_ID,
        server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
      });

      await service.promoteQualifyDevice(DEVICE_ID);

      expect(update).not.toHaveBeenCalled();
    });

    it('does nothing when the device is not a qualify device (role != null)', async () => {
      qualifyLookup.mockResolvedValue(null);

      await service.promoteQualifyDevice(DEVICE_ID);

      expect(findUnique).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
    });
  });
});
