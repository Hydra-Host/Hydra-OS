import { NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ServerLifecycleStatus } from '@repo/database';
import { LayerRecord } from '@repo/layers';
import { ConfigAtomWriter } from 'src/common/redis/config-atom-writer.service';
import { currentTransitionCause } from 'src/devices/device-status-effects/transition-cause';
import { PrismaClient } from 'src/prisma/prisma.client';
import { Mock, vi } from 'vitest';
import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { NetplanRedisWriterService } from '../../netplan/netplan-redis-writer.service';
import { LifecyclePreparationService } from '../lifecycle-preparation.service';

const DEVICE_UUID = '550e8400-e29b-41d4-a716-446655440042';
const JOB_ID = 'job-abc-123';
const ZONE_UUID = '550e8400-e29b-41d4-a716-446655440000';

function makeDevice(overrides: { zoneId?: string | null; status?: string } = {}) {
  return {
    id: DEVICE_UUID,
    zoneId: 'zoneId' in overrides ? overrides.zoneId : ZONE_UUID,
    status: overrides.status ?? 'INVENTORY',
  };
}

describe('LifecyclePreparationService', () => {
  let service: LifecyclePreparationService;
  let mockDeviceFindFirst: Mock;
  let mockDeviceUpdate: Mock;
  let mockDeleteDeploy: Mock;
  let mockLogger: { log: Mock; warn: Mock; error: Mock; debug: Mock; verbose: Mock; setContext: Mock };

  let mockDeviceFindUnique: Mock;
  let mockWriteRecordForDevice: Mock;
  let mockDeploymentFindFirst: Mock;
  let mockDeploymentUpdate: Mock;
  let mockDelKey: Mock;
  let mockServerUpdateMany: Mock;
  let mockServerFindUnique: Mock;
  let mockDeploymentUpdateMany: Mock;

  beforeEach(async () => {
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', '');
    mockDeviceFindFirst = vi.fn().mockResolvedValue(makeDevice());
    mockDeviceFindUnique = vi.fn().mockResolvedValue(makeDevice());
    mockDeviceUpdate = vi.fn().mockResolvedValue({});
    mockDeleteDeploy = vi.fn().mockResolvedValue(undefined);
    mockWriteRecordForDevice = vi.fn().mockResolvedValue({ written: true });
    mockDeploymentFindFirst = vi.fn().mockResolvedValue(null);
    mockDeploymentUpdate = vi.fn().mockResolvedValue({});
    mockDelKey = vi.fn().mockResolvedValue(undefined);
    mockServerUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    mockServerFindUnique = vi.fn().mockResolvedValue(null);
    mockDeploymentUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    mockLogger = {
      log: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      verbose: vi.fn(),
      setContext: vi.fn().mockReturnThis(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LifecyclePreparationService,
        {
          provide: PrismaClient,
          useValue: {
            device: {
              findFirst: mockDeviceFindFirst,
              findUnique: mockDeviceFindUnique,
              update: mockDeviceUpdate,
            },
            deployment: {
              findFirst: mockDeploymentFindFirst,
              update: mockDeploymentUpdate,
              updateMany: mockDeploymentUpdateMany,
            },
            server: { updateMany: mockServerUpdateMany, findUnique: mockServerFindUnique },
          },
        },
        {
          provide: NetplanRedisWriterService,
          useValue: { deleteDeploy: mockDeleteDeploy },
        },
        {
          provide: DeviceRecordPublisher,
          useValue: Object.assign(Object.create(DeviceRecordPublisher.prototype), {
            writeForDevice: mockWriteRecordForDevice,
          }),
        },
        { provide: ConfigAtomWriter, useValue: { delKey: mockDelKey } },
        {
          provide: `LoggerService${LifecyclePreparationService.name}`,
          useValue: mockLogger,
        },
      ],
    }).compile();

    service = module.get<LifecyclePreparationService>(LifecyclePreparationService);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  describe('prepareForDeprovision', () => {
    it('calls deleteDeploy with the correct zone prefix after the Prisma update', async () => {
      const callOrder: string[] = [];
      mockDeviceUpdate.mockImplementation(async () => {
        callOrder.push('prismaUpdate');
        return {};
      });
      mockDeleteDeploy.mockImplementation(async () => {
        callOrder.push('deleteDeploy');
      });

      await service.prepareForDeprovision(DEVICE_UUID, JOB_ID);

      expect(mockDeleteDeploy).toHaveBeenCalledOnce();
      expect(mockDeleteDeploy).toHaveBeenCalledWith(ZONE_UUID, DEVICE_UUID);
      expect(callOrder).toEqual(['prismaUpdate', 'deleteDeploy']);
    });

    it('throws NotFoundException when device is not found', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(null);

      await expect(service.prepareForDeprovision(DEVICE_UUID, JOB_ID)).rejects.toThrow(NotFoundException);

      expect(mockDeleteDeploy).not.toHaveBeenCalled();
    });

    it('updates Prisma with deprovisioning lifecycle status keyed by Device UUID', async () => {
      await service.prepareForDeprovision(DEVICE_UUID, JOB_ID);

      expect(mockDeviceUpdate).toHaveBeenCalledWith({
        where: { id: DEVICE_UUID },
        data: {
          lastJobId: JOB_ID,
          server: {
            upsert: {
              create: { lifecycleStatus: 'DEPROVISIONING' },
              update: { lifecycleStatus: 'DEPROVISIONING' },
            },
          },
        },
      });
    });

    it('logs a warning and skips deleteDeploy when device has no zoneId (null device)', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice({ zoneId: null }));

      await service.prepareForDeprovision(DEVICE_UUID, JOB_ID);

      expect(mockDeleteDeploy).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('skipping :deploy netplan deletion'),
        JOB_ID,
      );
    });

    it('propagates deleteDeploy failure to the caller', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());
      mockDeviceUpdate.mockResolvedValueOnce({});
      mockDeleteDeploy.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.prepareForDeprovision(DEVICE_UUID, JOB_ID)).rejects.toThrow('redis down');

      expect(mockDeviceUpdate).toHaveBeenCalledTimes(1);
      expect(mockDeleteDeploy).toHaveBeenCalledTimes(1);
    });
  });

  describe('prepareForProvision', () => {
    it('does not call deleteDeploy', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());

      await service.prepareForProvision(DEVICE_UUID, JOB_ID);

      expect(mockDeleteDeploy).not.toHaveBeenCalled();
    });

    it('publishes the device_record atom after the status flip', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());

      await service.prepareForProvision(DEVICE_UUID, JOB_ID);

      expect(mockWriteRecordForDevice).toHaveBeenCalledWith(DEVICE_UUID, { requestId: JOB_ID });
    });

    it('swallows publisher errors so a Redis blip does not block provisioning', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());
      mockWriteRecordForDevice.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.prepareForProvision(DEVICE_UUID, JOB_ID)).resolves.not.toThrow();
      expect(mockLogger.warn).toHaveBeenCalled();
    });

    it('warns (and does not throw) when the device_record publish is skipped by the staleness race', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());
      mockWriteRecordForDevice.mockResolvedValueOnce({ written: false, reason: 'stale' });

      await expect(service.prepareForProvision(DEVICE_UUID, JOB_ID)).resolves.not.toThrow();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipped device_record publish for prepareForProvision'),
        JOB_ID,
      );
    });

    it('logs an expected skip (no warn) when the role is not published', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());
      mockWriteRecordForDevice.mockResolvedValueOnce({ written: false, reason: 'role-not-published' });

      await expect(service.prepareForProvision(DEVICE_UUID, JOB_ID)).resolves.not.toThrow();
      expect(mockLogger.warn).not.toHaveBeenCalled();
      expect(mockLogger.log).toHaveBeenCalledWith(expect.stringContaining('not in the publish allow-list'), JOB_ID);
    });
  });

  describe('prepareForDeprovision device_record hook', () => {
    it('publishes the device_record atom after the status flip', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());

      await service.prepareForDeprovision(DEVICE_UUID, JOB_ID);

      expect(mockWriteRecordForDevice).toHaveBeenCalledWith(DEVICE_UUID, { requestId: JOB_ID });
    });

    it('swallows publisher errors so a Redis blip does not block deprovision', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());
      mockWriteRecordForDevice.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.prepareForDeprovision(DEVICE_UUID, JOB_ID)).resolves.not.toThrow();
      expect(mockLogger.warn).toHaveBeenCalled();
    });

    it('warns (and does not throw) when the device_record publish is skipped by the staleness race', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());
      mockWriteRecordForDevice.mockResolvedValueOnce({ written: false, reason: 'stale' });

      await expect(service.prepareForDeprovision(DEVICE_UUID, JOB_ID)).resolves.not.toThrow();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Skipped device_record publish for prepareForDeprovision'),
        JOB_ID,
      );
    });

    it('logs an expected skip (no warn) when the role is not published', async () => {
      mockDeviceFindUnique.mockResolvedValueOnce(makeDevice());
      mockWriteRecordForDevice.mockResolvedValueOnce({ written: false, reason: 'role-not-published' });

      await expect(service.prepareForDeprovision(DEVICE_UUID, JOB_ID)).resolves.not.toThrow();
      expect(mockLogger.warn).not.toHaveBeenCalled();
      expect(mockLogger.log).toHaveBeenCalledWith(expect.stringContaining('not in the publish allow-list'), JOB_ID);
    });
  });

  describe('rescue keys on a lifecycle boot', () => {
    const rescueKeyAtom = `device:${DEVICE_UUID}:rescue:ssh_pub_keys`;

    it('drops the rescue keys before a provision boot even with no active deployment', async () => {
      await service.prepareForProvision(DEVICE_UUID, JOB_ID);

      expect(mockDeploymentUpdate).not.toHaveBeenCalled();
      expect(mockDelKey).toHaveBeenCalledWith(ZONE_UUID, rescueKeyAtom);
    });

    it('drops the rescue keys before a deprovision boot', async () => {
      await service.prepareForDeprovision(DEVICE_UUID, JOB_ID);

      expect(mockDelKey).toHaveBeenCalledWith(ZONE_UUID, rescueKeyAtom);
    });

    it('warns and still prepares the deprovision when the rescue key delete fails', async () => {
      mockDelKey.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.prepareForDeprovision(DEVICE_UUID, JOB_ID)).resolves.toBeUndefined();

      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('rescue ssh_pub_keys'), JOB_ID);
      expect(mockWriteRecordForDevice).toHaveBeenCalledWith(DEVICE_UUID, { requestId: JOB_ID });
    });
  });

  describe('setDeploymentRescueOs', () => {
    it('no-ops when there is no active deployment', async () => {
      mockDeploymentFindFirst.mockResolvedValueOnce(null);

      await service.setDeploymentRescueOs(DEVICE_UUID, 'brokkr-discovery', JOB_ID);

      expect(mockDeploymentUpdate).not.toHaveBeenCalled();
    });

    it('warns and returns without updating when the layer slug is not found', async () => {
      mockDeploymentFindFirst.mockResolvedValueOnce({ id: 'deploy-1' });
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValueOnce(null);

      await service.setDeploymentRescueOs(DEVICE_UUID, 'nonexistent-os', JOB_ID);

      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('not found'), JOB_ID);
      expect(mockDeploymentUpdate).not.toHaveBeenCalled();
    });

    it('writes rescueLayerId when the layer slug resolves', async () => {
      mockDeploymentFindFirst.mockResolvedValueOnce({ id: 'deploy-1' });
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValueOnce({ id: 'layer-uuid-123' } as any);

      await service.setDeploymentRescueOs(DEVICE_UUID, 'brokkr-discovery', JOB_ID);

      expect(mockDeploymentUpdate).toHaveBeenCalledWith({
        where: { id: 'deploy-1' },
        data: { rescueLayerId: 'layer-uuid-123' },
      });
    });

    it('clears rescueLayerId when osSlug is null', async () => {
      mockDeploymentFindFirst.mockResolvedValueOnce({ id: 'deploy-1' });

      await service.setDeploymentRescueOs(DEVICE_UUID, null, JOB_ID);

      expect(mockDeploymentUpdate).toHaveBeenCalledWith({
        where: { id: 'deploy-1' },
        data: { rescueLayerId: null },
      });
    });
  });

  describe('readServerLifecycle', () => {
    it('reads the server lifecycle status by device id', async () => {
      mockServerFindUnique.mockResolvedValueOnce({ lifecycleStatus: ServerLifecycleStatus.PROVISIONED });

      await expect(service.readServerLifecycle(DEVICE_UUID)).resolves.toBe(ServerLifecycleStatus.PROVISIONED);
      expect(mockServerFindUnique).toHaveBeenCalledWith({
        where: { deviceId: DEVICE_UUID },
        select: { lifecycleStatus: true },
      });
    });

    it('returns null when the device has no server row', async () => {
      await expect(service.readServerLifecycle(DEVICE_UUID)).resolves.toBeNull();
    });
  });

  describe('readActiveRescueLayerId', () => {
    it("reads the newest open deployment's rescue layer", async () => {
      mockDeploymentFindFirst.mockResolvedValueOnce({ rescueLayerId: 'layer-1' });

      await expect(service.readActiveRescueLayerId(DEVICE_UUID)).resolves.toBe('layer-1');
      expect(mockDeploymentFindFirst).toHaveBeenCalledWith({
        where: { server: { deviceId: DEVICE_UUID }, endDate: null },
        orderBy: { startDate: 'desc' },
        select: { rescueLayerId: true },
      });
    });

    it('returns null when there is no open deployment', async () => {
      await expect(service.readActiveRescueLayerId(DEVICE_UUID)).resolves.toBeNull();
    });
  });

  describe('revertRescueBootTarget', () => {
    const rescue = { deploymentId: 'dep-1', layerId: null, priorLayerId: 'layer-live' };

    it('puts the prior boot target back only while the deployment still holds the one the job set, then republishes', async () => {
      const callOrder: string[] = [];
      mockDeploymentUpdateMany.mockImplementation(async () => {
        callOrder.push('restore');
        return { count: 1 };
      });
      mockWriteRecordForDevice.mockImplementation(async () => {
        callOrder.push('republish');
        return { written: true };
      });

      await service.revertRescueBootTarget(DEVICE_UUID, JOB_ID, rescue);

      expect(mockDeploymentUpdateMany).toHaveBeenCalledWith({
        where: { id: 'dep-1', endDate: null, rescueLayerId: null },
        data: { rescueLayerId: 'layer-live' },
      });
      expect(mockWriteRecordForDevice).toHaveBeenCalledWith(DEVICE_UUID, { requestId: JOB_ID });
      expect(callOrder).toEqual(['restore', 'republish']);
    });

    it('leaves device_record alone when a newer boot target replaced the one the job set', async () => {
      mockDeploymentUpdateMany.mockResolvedValueOnce({ count: 0 });

      await service.revertRescueBootTarget(DEVICE_UUID, JOB_ID, rescue);

      expect(mockWriteRecordForDevice).not.toHaveBeenCalled();
    });

    it("logs and resolves when the restore fails, so the reboot's own error is not masked", async () => {
      mockDeploymentUpdateMany.mockRejectedValueOnce(new Error('db down'));

      await expect(service.revertRescueBootTarget(DEVICE_UUID, JOB_ID, rescue)).resolves.toBeUndefined();
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('db down'), undefined, JOB_ID);
      expect(mockWriteRecordForDevice).not.toHaveBeenCalled();
    });

    it('resolves with a warning when the republish after the restore fails', async () => {
      mockDeploymentUpdateMany.mockResolvedValueOnce({ count: 1 });
      mockWriteRecordForDevice.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.revertRescueBootTarget(DEVICE_UUID, JOB_ID, rescue)).resolves.toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('redis down'), JOB_ID);
      expect(mockLogger.error).not.toHaveBeenCalled();
    });
  });

  describe('revertProvisionPreparation', () => {
    it("restores the prior status only while the server is still PROVISIONING under this job's stamp", async () => {
      await service.revertProvisionPreparation(DEVICE_UUID, JOB_ID, ServerLifecycleStatus.INVENTORY, null);

      expect(mockServerUpdateMany).toHaveBeenCalledWith({
        where: {
          deviceId: DEVICE_UUID,
          lifecycleStatus: ServerLifecycleStatus.PROVISIONING,
          device: { lastJobId: JOB_ID, deletedAt: null },
        },
        data: { lifecycleStatus: ServerLifecycleStatus.INVENTORY },
      });
    });

    it('restores the rescue layer only while it is still brokkr-discovery, before republishing device_record', async () => {
      const callOrder: string[] = [];
      mockDeploymentUpdateMany.mockImplementation(async () => {
        callOrder.push('rescueRestore');
        return { count: 1 };
      });
      mockWriteRecordForDevice.mockImplementation(async () => {
        callOrder.push('republish');
        return { written: true };
      });

      await service.revertProvisionPreparation(DEVICE_UUID, JOB_ID, ServerLifecycleStatus.PROVISIONED, 'layer-prior');

      expect(mockDeploymentUpdateMany).toHaveBeenCalledWith({
        where: { server: { deviceId: DEVICE_UUID }, endDate: null, rescueLayer: { slug: 'brokkr-discovery' } },
        data: { rescueLayerId: 'layer-prior' },
      });
      expect(mockWriteRecordForDevice).toHaveBeenCalledWith(DEVICE_UUID, { requestId: JOB_ID });
      expect(callOrder).toEqual(['rescueRestore', 'republish']);
    });

    it('leaves the deployment and device_record to a newer job when the status guard matches nothing', async () => {
      mockServerUpdateMany.mockResolvedValueOnce({ count: 0 });

      await service.revertProvisionPreparation(DEVICE_UUID, JOB_ID, ServerLifecycleStatus.INVENTORY, null);

      expect(mockDeploymentUpdateMany).not.toHaveBeenCalled();
      expect(mockWriteRecordForDevice).not.toHaveBeenCalled();
    });

    it.each([null, ServerLifecycleStatus.PROVISIONING])('writes nothing when the prior status is %s', async (prior) => {
      await service.revertProvisionPreparation(DEVICE_UUID, JOB_ID, prior, null);

      expect(mockServerUpdateMany).not.toHaveBeenCalled();
      expect(mockDeploymentUpdateMany).not.toHaveBeenCalled();
      expect(mockWriteRecordForDevice).not.toHaveBeenCalled();
    });

    it("logs and resolves when a write fails, so the provision's own error is not masked", async () => {
      mockServerUpdateMany.mockRejectedValueOnce(new Error('db down'));

      await expect(
        service.revertProvisionPreparation(DEVICE_UUID, JOB_ID, ServerLifecycleStatus.INVENTORY, null),
      ).resolves.toBeUndefined();
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('db down'), undefined, JOB_ID);
    });

    it('marks only the status restore as a revert, so its transition notifications are skipped', async () => {
      let statusCause: unknown;
      let rescueCause: unknown;
      mockServerUpdateMany.mockImplementationOnce(async () => {
        statusCause = currentTransitionCause();
        return { count: 1 };
      });
      mockDeploymentUpdateMany.mockImplementationOnce(async () => {
        rescueCause = currentTransitionCause();
        return { count: 1 };
      });

      await service.revertProvisionPreparation(DEVICE_UUID, JOB_ID, ServerLifecycleStatus.INVENTORY, null);

      expect(statusCause).toEqual({ jobId: JOB_ID, revert: true });
      expect(rescueCause).toBeNull();
    });
  });
});
