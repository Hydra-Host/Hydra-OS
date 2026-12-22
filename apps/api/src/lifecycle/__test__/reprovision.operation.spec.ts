import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE } from '@repo/active-record';
import { LayerKind, RequestSource, StorageDriveType, TeeCapability } from '@repo/database';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { ProvisionValidatorService } from 'src/provision/processors';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LifecycleRepository } from '../lifecycle.repository';
import { ProvisionDispatcher } from '../operations/provision-dispatch';
import { ReprovisionOperation, type ReprovisionRequest } from '../operations/reprovision.operation';
import { ineligibleDevices, teeRequests } from './test-helpers';

type FindOne = typeof DeploymentRecord.findOneUnscoped;

const input: ReprovisionRequest = {
  deviceId: 'device-1',
  userId: 'user-1',
  organizationId: 'org-1',
  deploymentName: 'my-box',
  operatingSystemSlug: 'ubuntu-22',
  sshKeyIds: ['key-1'],
  diskLayouts: [],
  cloudInit: null,
  ipxeUrl: null,
  customizations: null,
  source: RequestSource.API,
};

const raidLayout: ReprovisionRequest['diskLayouts'][number] = {
  config: 'raid1',
  format: 'ext4',
  mountpoint: '/',
  diskType: 'NVMe',
  disks: ['nvme0n1', 'nvme1n1'],
  wipe: true,
};

const storageDrives = (secondType: StorageDriveType = StorageDriveType.NVME) => [
  {
    name: 'nvme0n1',
    type: StorageDriveType.NVME,
    sizeBytes: BigInt(1_000_000_000_000),
    model: 'Samsung PM9A3',
    serial: null,
    wwn: null,
  },
  {
    name: 'nvme1n1',
    type: secondType,
    sizeBytes: BigInt(1_000_000_000_000),
    model: 'Samsung PM9A3',
    serial: null,
    wwn: null,
  },
];

describe('ReprovisionOperation', () => {
  const repo = { fetchReprovisionableDevice: vi.fn() };
  const provisionDispatcher = { dispatch: vi.fn().mockResolvedValue(undefined) };
  const deviceContext = { resolve: vi.fn() };
  const ipmiError = new BadRequestException('Device device-1 has no IPv4 IPMI address on its management interface');

  let operation: ReprovisionOperation;

  beforeEach(async () => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    deviceContext.resolve.mockReset().mockResolvedValue({});
    const moduleRef = await Test.createTestingModule({
      providers: [
        ReprovisionOperation,
        { provide: LifecycleRepository, useValue: repo },
        { provide: ProvisionDispatcher, useValue: provisionDispatcher },
        ProvisionValidatorService,
        { provide: DeviceContextService, useValue: deviceContext },
      ],
    }).compile();
    operation = moduleRef.get(ReprovisionOperation);
  });

  describe('assembleContext', () => {
    it('validates and resolves the base layer, org, and pubkeys', async () => {
      repo.fetchReprovisionableDevice.mockResolvedValue({
        device: {
          storageDrives: [],
          server: {
            deployments: [{ id: 'dep-1', customer: { id: 'org-1' } }],
          },
        },
        sshKeys: [{ id: 'key-1', key: 'ssh-ed25519 AAA' }],
        baseLayer: { id: 'layer-1', slug: 'ubuntu-22', kind: LayerKind.BASE },
      });

      await expect(operation.assembleContext(input)).resolves.toEqual({
        baseLayerId: 'layer-1',
        organizationId: 'org-1',
        deploymentId: 'dep-1',
        pubkeys: ['ssh-ed25519 AAA'],
      });
    });

    it('throws when the device is missing', async () => {
      repo.fetchReprovisionableDevice.mockResolvedValue({ device: null, sshKeys: [], baseLayer: null });
      await expect(operation.assembleContext(input)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws when the base layer is not found', async () => {
      repo.fetchReprovisionableDevice.mockResolvedValue({
        device: { server: { deployments: [{ customer: { id: 'org-1' } }] }, storageDrives: [] },
        sshKeys: [{ id: 'key-1', key: 'ssh-ed25519 AAA' }],
        baseLayer: null,
      });
      await expect(operation.assembleContext(input)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws when an SSH key is missing', async () => {
      repo.fetchReprovisionableDevice.mockResolvedValue({
        device: { server: { deployments: [] }, storageDrives: [] },
        sshKeys: [],
        baseLayer: { id: 'layer-1', slug: 'ubuntu-22', kind: LayerKind.BASE },
      });
      await expect(operation.assembleContext(input)).rejects.toBeInstanceOf(NotFoundException);
    });

    it('throws when the layer kind is not installable (not BASE)', async () => {
      repo.fetchReprovisionableDevice.mockResolvedValue({
        device: { server: { deployments: [] }, storageDrives: [] },
        sshKeys: [{ id: 'key-1', key: 'k' }],
        baseLayer: { id: 'layer-1', slug: 'ubuntu-22', kind: LayerKind.COMPONENT },
      });
      await expect(operation.assembleContext(input)).rejects.toBeInstanceOf(BadRequestException);
    });

    it('rejects a mixed RAID group before deployment updates', async () => {
      const findOne = vi.spyOn(DeploymentRecord, 'findOneUnscoped');
      repo.fetchReprovisionableDevice.mockResolvedValue({
        device: {
          server: { deployments: [{ customer: { id: 'org-1' } }] },
          storageDrives: storageDrives(StorageDriveType.HDD),
        },
        sshKeys: [{ id: 'key-1', key: 'ssh-ed25519 AAA' }],
        baseLayer: { id: 'layer-1', slug: 'ubuntu-22', kind: LayerKind.BASE },
      });

      await expect(operation.assembleContext({ ...input, diskLayouts: [raidLayout] })).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(findOne).not.toHaveBeenCalled();
    });

    it('accepts a homogeneous RAID group', async () => {
      repo.fetchReprovisionableDevice.mockResolvedValue({
        device: {
          server: { deployments: [{ id: 'dep-1', customer: { id: 'org-1' } }] },
          storageDrives: storageDrives(),
        },
        sshKeys: [{ id: 'key-1', key: 'ssh-ed25519 AAA' }],
        baseLayer: { id: 'layer-1', slug: 'ubuntu-22', kind: LayerKind.BASE },
      });

      await expect(operation.assembleContext({ ...input, diskLayouts: [raidLayout] })).resolves.toEqual({
        baseLayerId: 'layer-1',
        organizationId: 'org-1',
        deploymentId: 'dep-1',
        pubkeys: ['ssh-ed25519 AAA'],
      });
    });

    it('rejects a device whose zone-controller dispatch context does not resolve, before the deployment is rewritten', async () => {
      const findOne = vi.spyOn(DeploymentRecord, 'findOneUnscoped');
      repo.fetchReprovisionableDevice.mockResolvedValue({
        device: { server: { deployments: [{ id: 'dep-1', customer: { id: 'org-1' } }] }, storageDrives: [] },
        sshKeys: [{ id: 'key-1', key: 'ssh-ed25519 AAA' }],
        baseLayer: { id: 'layer-1', slug: 'ubuntu-22', kind: LayerKind.BASE },
      });
      deviceContext.resolve.mockRejectedValueOnce(ipmiError);

      await expect(operation.assembleContext(input)).rejects.toBe(ipmiError);
      expect(deviceContext.resolve).toHaveBeenCalledWith('device-1');
      expect(findOne).not.toHaveBeenCalled();
      expect(provisionDispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('keeps the missing-device 404 ahead of the dispatch-context check', async () => {
      repo.fetchReprovisionableDevice.mockResolvedValue({ device: null, sshKeys: [], baseLayer: null });
      deviceContext.resolve.mockRejectedValue(ipmiError);

      await expect(operation.assembleContext(input)).rejects.toBeInstanceOf(NotFoundException);
      expect(deviceContext.resolve).not.toHaveBeenCalled();
    });

    const teeDevice = (gpuModel: string | null, teeCapable: TeeCapability) => ({
      device: {
        gpus: gpuModel ? [{ model: gpuModel }] : [],
        storageDrives: [],
        server: { teeCapable, deployments: [{ id: 'dep-1', customer: { id: 'org-1' } }] },
      },
      sshKeys: [{ id: 'key-1', key: 'ssh-ed25519 AAA' }],
      baseLayer: { id: 'layer-1', slug: 'ubuntu-22', kind: LayerKind.BASE },
    });


    describe.each(teeRequests)('a reprovision that requests TEE through $name', ({ request }) => {
      it.each(ineligibleDevices)('is refused on $name before any save', async ({ gpuModel, teeCapable }) => {
        const findOne = vi.spyOn(DeploymentRecord, 'findOneUnscoped');
        repo.fetchReprovisionableDevice.mockResolvedValue(teeDevice(gpuModel, teeCapable));

        const attempt = operation.assembleContext({ ...input, ...request });

        await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
        await expect(attempt).rejects.toThrow('TEE is not supported on this device');
        expect(deviceContext.resolve).not.toHaveBeenCalled();
        expect(findOne).not.toHaveBeenCalled();
        expect(provisionDispatcher.dispatch).not.toHaveBeenCalled();
      });

      it.each([
        { name: 'a capable H100 host', gpuModel: 'NVIDIA H100 80GB HBM3' },
        { name: 'a capable host without a gpu', gpuModel: null },
      ])('is accepted on $name', async ({ gpuModel }) => {
        repo.fetchReprovisionableDevice.mockResolvedValue(teeDevice(gpuModel, TeeCapability.TRUE));

        await expect(operation.assembleContext({ ...input, ...request })).resolves.toMatchObject({
          deploymentId: 'dep-1',
        });
      });
    });

    it.each(ineligibleDevices)('accepts a reprovision without a TEE signal on $name', async ({ gpuModel, teeCapable }) => {
      repo.fetchReprovisionableDevice.mockResolvedValue(teeDevice(gpuModel, teeCapable));

      await expect(operation.assembleContext({ ...input, tee: false })).resolves.toMatchObject({
        deploymentId: 'dep-1',
      });
    });
  });

  describe('dispatch', () => {
    it('updates the deployment then publishes the provision saga', async () => {
      const record = {
        updateBaseLayer: vi.fn().mockReturnThis(),
        rename: vi.fn().mockReturnThis(),
        updateCustomIpxeScript: vi.fn().mockReturnThis(),
        updateDiskEncryption: vi.fn().mockReturnThis(),
        save: vi.fn().mockResolvedValue(undefined),
        updateSshKeys: vi.fn().mockResolvedValue(undefined),
        data: { id: 'dep-1' },
      };
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
        record as unknown as Awaited<ReturnType<FindOne>>,
      );

      await operation.dispatch({
        input,
        organizationId: 'org-1',
        baseLayerId: 'layer-1',
        pubkeys: ['k'],
        jobId: 'job-1',
      });

      expect(record.updateBaseLayer).toHaveBeenCalledWith('layer-1');
      expect(record.rename).toHaveBeenCalledWith('my-box');
      expect(record.updateDiskEncryption).toHaveBeenCalledWith(false);
      expect(record.updateSshKeys).toHaveBeenCalledWith(['key-1']);
      expect(provisionDispatcher.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({
          deviceId: 'device-1',
          jobId: 'job-1',
          deploymentId: 'dep-1',
          pubkeys: ['k'],
          status: 'reprovisioning',
        }),
      );
    });

    it('aborts before SSH keys or the saga when the record save answers a nickname conflict', async () => {
      const record = {
        updateBaseLayer: vi.fn().mockReturnThis(),
        rename: vi.fn().mockReturnThis(),
        updateCustomIpxeScript: vi.fn().mockReturnThis(),
        updateDiskEncryption: vi.fn().mockReturnThis(),
        save: vi.fn().mockRejectedValue(new ConflictException(DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE)),
        updateSshKeys: vi.fn().mockResolvedValue(undefined),
        data: { id: 'dep-1' },
      };
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(
        record as unknown as Awaited<ReturnType<FindOne>>,
      );

      const error = await operation
        .dispatch({ input, organizationId: 'org-1', baseLayerId: 'layer-1', pubkeys: ['k'], jobId: 'job-1' })
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error).toHaveProperty('message', DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE);
      expect(record.rename).toHaveBeenCalledWith('my-box');
      expect(record.updateSshKeys).not.toHaveBeenCalled();
      expect(provisionDispatcher.dispatch).not.toHaveBeenCalled();
    });

    it('throws when there is no organization (no active deployment)', async () => {
      await expect(
        operation.dispatch({ input, organizationId: null, baseLayerId: 'layer-1', pubkeys: [], jobId: 'job-1' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(provisionDispatcher.dispatch).not.toHaveBeenCalled();
    });
  });
});
