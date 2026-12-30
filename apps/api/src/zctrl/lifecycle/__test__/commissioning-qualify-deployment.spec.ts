import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { LayerKind, ServerLifecycleStatus } from '@repo/database';
import { LayerRecord } from '@repo/layers';
import { LifecycleJobRecord } from '@repo/lifecycle';
import { DeploymentProjectRecord } from 'src/deployments/deployment-project.record';
import { DeviceLifecycleClaim } from 'src/lifecycle/device-lifecycle-claim';
import { PrismaClient } from 'src/prisma/prisma.client';
import { Mock, vi } from 'vitest';
import { DeviceContextService } from '../../device-context.service';
import { ZctrlQueueService } from '../../queue/zctrl-queue.service';
import type { StorageLayoutData } from '../../types/discovery-processors.types';
import { ZctrlCommissioningService } from '../commissioning.service';
import { LifecyclePreparationService } from '../lifecycle-preparation.service';
import { ZctrlProvisionService } from '../provision.service';

const DEVICE_ID = 'device-1';
const JOB_ID = 'job-1';

const STORAGE_LAYOUTS: StorageLayoutData = {
  configs: [
    {
      disk_group_name: 'ssd',
      disk_type: 'ssd',
      disks: [{ name: 'sda' }],
      capabilities: [],
      size_per_disk: 500,
      file_systems: ['ext4'],
      num_disks: 1,
    },
  ],
  default: {
    os_disks_group: { config: 'raid1', file_system: 'ext4', group: 'ssd', mountpoint: '/' },
    data_disks_groups: [],
    cold_storage_disks_groups: [],
  },
};

const NO_QUALIFYING_STORAGE_LAYOUTS: StorageLayoutData = {
  configs: [],
  default: { os_disks_group: null, data_disks_groups: [], cold_storage_disks_groups: [] },
};

function makeDevice(
  overrides?: Partial<{
    supplierId: string | null;
    zone: { organizationId: string } | null;
    storageLayouts: StorageLayoutData;
  }>,
) {
  const { storageLayouts, ...rest } = overrides ?? {};
  return {
    id: DEVICE_ID,
    supplierId: 'org-1',
    zone: { organizationId: 'org-1' },
    server: { id: 'server-1', storageLayouts: storageLayouts ?? STORAGE_LAYOUTS },
    ...rest,
  };
}

function noopLogger(): { log: Mock; warn: Mock; error: Mock; debug: Mock; verbose: Mock; setContext: Mock } {
  return { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn(), setContext: vi.fn() };
}

describe('ZctrlCommissioningService — createQualifyDeployment guard paths', () => {
  let service: ZctrlCommissioningService;
  let mockDeviceFindUnique: Mock;
  let mockOsFindUnique: Mock;
  let mockMemberFindMany: Mock;

  beforeEach(async () => {
    mockDeviceFindUnique = vi.fn();
    mockOsFindUnique = vi.fn();
    mockMemberFindMany = vi.fn();
    vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(null);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ZctrlCommissioningService,
        {
          provide: PrismaClient,
          useValue: {
            device: { findUnique: mockDeviceFindUnique },
            operatingSystem: { findUnique: mockOsFindUnique },
            member: { findMany: mockMemberFindMany },
            job: { create: vi.fn().mockResolvedValue({ id: JOB_ID }) },
            deployment: { create: vi.fn().mockResolvedValue({ id: 'dep-1' }) },
          },
        },
        { provide: ZctrlQueueService, useValue: {} },
        { provide: ZctrlProvisionService, useValue: { provisionDevice: vi.fn().mockResolvedValue({}) } },
        { provide: LifecyclePreparationService, useValue: {
            prepareForProvision: vi.fn(),
            readServerLifecycle: vi.fn().mockResolvedValue(ServerLifecycleStatus.PROVISIONING),
          },
        },
        {
          provide: DeviceLifecycleClaim,
          useValue: { runExclusive: (_deviceId: string, work: () => Promise<unknown>) => work() },
        },
        { provide: DeviceContextService, useValue: {} },
        { provide: ConfigService, useValue: { get: vi.fn() } },
        { provide: `LoggerService${ZctrlCommissioningService.name}`, useValue: noopLogger() },
      ],
    }).compile();

    service = module.get(ZctrlCommissioningService);
  });

  const qualify = () => service.enqueueQualifyProvision(DEVICE_ID, JOB_ID);

  it('rejects when the Layer record is missing', async () => {
    mockDeviceFindUnique.mockResolvedValue(makeDevice());
    mockOsFindUnique.mockResolvedValue({ id: 'os-1' });
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(null);

    await expect(qualify()).rejects.toThrow(BadRequestException);
    await expect(qualify()).rejects.toThrow(/run seed-from-manifest/);
  });

  it('rejects when the Layer kind is not BASE', async () => {
    mockDeviceFindUnique.mockResolvedValue(makeDevice());
    mockOsFindUnique.mockResolvedValue({ id: 'os-1' });
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-1', kind: LayerKind.LIVE } as any);

    await expect(qualify()).rejects.toThrow(BadRequestException);
    await expect(qualify()).rejects.toThrow(/not installable/);
  });

  it('rejects when the device has no owning organization', async () => {
    mockDeviceFindUnique.mockResolvedValue(makeDevice({ supplierId: null, zone: null }));
    mockOsFindUnique.mockResolvedValue({ id: 'os-1' });
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-1', kind: LayerKind.BASE } as any);
    const findOrCreateSpy = vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped');

    await expect(qualify()).rejects.toThrow(BadRequestException);
    await expect(qualify()).rejects.toThrow(/no owning organization/);
    expect(findOrCreateSpy).not.toHaveBeenCalled();
  });

  it('rejects when the organization has no owner-capable member', async () => {
    mockDeviceFindUnique.mockResolvedValue(makeDevice());
    mockOsFindUnique.mockResolvedValue({ id: 'os-1' });
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-1', kind: LayerKind.BASE } as any);
    mockMemberFindMany.mockResolvedValue([]);
    const findOrCreateSpy = vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped');

    await expect(qualify()).rejects.toThrow(BadRequestException);
    await expect(qualify()).rejects.toThrow(/no owner-capable member/);
    expect(findOrCreateSpy).not.toHaveBeenCalled();
    expect(mockMemberFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: 'org-1',
          deletedAt: null,
          user: { kind: 'Human' },
          assignedRole: {
            rolePermissions: {
              some: {
                permission: { resource: 'organization', action: 'manage-owners' },
              },
            },
          },
        },
      }),
    );
  });

  it('rejects a prefiltered candidate that lacks the rest of the permission catalog', async () => {
    mockDeviceFindUnique.mockResolvedValue(makeDevice());
    mockOsFindUnique.mockResolvedValue({ id: 'os-1' });
    vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue({ id: 'layer-1', kind: LayerKind.BASE } as any);
    mockMemberFindMany.mockResolvedValue([
      {
        userId: 'user-1',
        assignedRole: {
          rolePermissions: [{ permission: { resource: 'organization', action: 'manage-owners' } }],
        },
      },
    ]);

    await expect(qualify()).rejects.toThrow(/no owner-capable member/);
  });

  it('rejects when the device has no storage layouts that qualify for provision', async () => {
    mockDeviceFindUnique.mockResolvedValue(makeDevice({ storageLayouts: NO_QUALIFYING_STORAGE_LAYOUTS }));
    const findOrCreateSpy = vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped');

    await expect(qualify()).rejects.toThrow(BadRequestException);
    await expect(qualify()).rejects.toThrow(/no storage layouts that qualify/);
    expect(findOrCreateSpy).not.toHaveBeenCalled();
  });
});
