import { BadRequestException, ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { InterfaceType, JobType, LayerKind, LifecycleJobPhase, ServerLifecycleStatus } from '@repo/database';
import { LifecycleJobRecord } from '@repo/lifecycle';
import { DeploymentProjectRecord } from 'src/deployments/deployment-project.record';
import { jobAt } from 'src/lifecycle/__test__/test-helpers';
import { DeviceLifecycleClaim } from 'src/lifecycle/device-lifecycle-claim';
import { MAIN_APP_PERMISSIONS } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';
import { Mock, vi } from 'vitest';
import { DeviceContextService } from '../../device-context.service';
import { ZctrlQueueService } from '../../queue/zctrl-queue.service';
import { ZctrlCommissioningService } from '../commissioning.service';
import { LifecyclePreparationService } from '../lifecycle-preparation.service';
import { ZctrlProvisionService } from '../provision.service';

const DEVICE_ID = 'device-1';
const JOB_ID = 'job-1';
const ORG_ID = 'org-1';
const OWNER_USER_ID = 'user-owner-1';
const OS_SLUG = 'ubuntu-24.04';

function makeDevice() {
  return {
    id: DEVICE_ID,
    supplierId: ORG_ID,
    zone: { organizationId: ORG_ID },
    server: {
      id: 'server-1',
      storageLayouts: {
        configs: [
          {
            disk_group_name: 'nvme',
            disk_type: 'nvme',
            size_per_disk: 500,
            disks: [{ wwn: '0x500a', serial: 'S1', name: 'nvme0n1' }],
          },
        ],
      },
    },
    interfaces: [],
  };
}

function makeOwnerMember() {
  return {
    userId: OWNER_USER_ID,
    assignedRole: {
      rolePermissions: MAIN_APP_PERMISSIONS.map(({ resource, action }) => ({
        permission: { resource, action },
      })),
    },
  };
}

describe('ZctrlCommissioningService.enqueueQualifyProvision', () => {
  let service: ZctrlCommissioningService;
  let mockLayerFindUnique: Mock;
  let mockOpenDeprovision: Mock;
  let mockClaim: { acquireWithin: Mock; release: Mock; runExclusive: DeviceLifecycleClaim['runExclusive'] };
  let mockPrisma: {
    device: { findUnique: Mock };
    job: { create: Mock };
    member: { findMany: Mock };
    deployment: { create: Mock };
  };
  let mockProvisionService: { provisionDevice: Mock };
  let mockLifecyclePrep: { prepareForProvision: Mock; readServerLifecycle: Mock };
  let mockLogger: { log: Mock; warn: Mock; error: Mock; debug: Mock; verbose: Mock; setContext: Mock };

  beforeEach(async () => {
    mockLayerFindUnique = vi.fn();
    mockOpenDeprovision = vi.fn().mockResolvedValue(null);
    mockClaim = {
      acquireWithin: vi.fn().mockResolvedValue('claim-1'),
      release: vi.fn(),
      runExclusive: DeviceLifecycleClaim.prototype.runExclusive,
    };

    ActiveRecordRegistry.configureForTest({
      layer: { findUnique: mockLayerFindUnique },
      lifecycleJob: { findFirst: mockOpenDeprovision },
    });

    mockPrisma = {
      device: { findUnique: vi.fn() },
      job: { create: vi.fn().mockResolvedValue({ id: JOB_ID }) },
      member: { findMany: vi.fn() },
      deployment: { create: vi.fn() },
    };

    mockProvisionService = {
      provisionDevice: vi.fn().mockResolvedValue({ success: true }),
    };

    mockLifecyclePrep = {
      prepareForProvision: vi.fn().mockResolvedValue(undefined),
      readServerLifecycle: vi.fn().mockResolvedValue(ServerLifecycleStatus.PROVISIONING),
    };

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
        ZctrlCommissioningService,
        { provide: ZctrlQueueService, useValue: { enqueueSagaJob: vi.fn() } },
        { provide: ZctrlProvisionService, useValue: mockProvisionService },
        { provide: LifecyclePreparationService, useValue: mockLifecyclePrep },
        { provide: DeviceContextService, useValue: { resolve: vi.fn() } },
        { provide: DeviceLifecycleClaim, useValue: mockClaim },
        { provide: PrismaClient, useValue: mockPrisma },
        { provide: ConfigService, useValue: { get: vi.fn() } },
        { provide: `LoggerService${ZctrlCommissioningService.name}`, useValue: mockLogger },
      ],
    }).compile();

    service = module.get<ZctrlCommissioningService>(ZctrlCommissioningService);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('rejects a non-BASE OS layer with BadRequestException', async () => {
    mockPrisma.device.findUnique.mockResolvedValueOnce(makeDevice());
    mockLayerFindUnique.mockResolvedValueOnce({
      id: 'layer-component',
      slug: OS_SLUG,
      kind: LayerKind.COMPONENT,
    });

    const error = await service.enqueueQualifyProvision(DEVICE_ID, JOB_ID).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(BadRequestException);
    expect(error).toMatchObject({ message: expect.stringMatching(/is not installable/) });
    expect(mockPrisma.job.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.deployment.create).not.toHaveBeenCalled();
  });

  function mockBaseDeployment(): void {
    mockLayerFindUnique.mockResolvedValueOnce({ id: 'layer-base', slug: OS_SLUG, kind: LayerKind.BASE });
    mockPrisma.member.findMany.mockResolvedValueOnce([
      {
        userId: OWNER_USER_ID,
        assignedRole: {
          rolePermissions: MAIN_APP_PERMISSIONS.map(({ resource, action }) => ({
            permission: { resource, action },
          })),
        },
      },
    ]);
    mockPrisma.deployment.create.mockResolvedValueOnce({ id: 'dep-1' });
    vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped').mockResolvedValue({ id: 'proj-1' } as any);
  }

  it('creates a deployment when the layer is kind=BASE', async () => {
    const deploymentId = 'dep-1';
    mockPrisma.device.findUnique.mockResolvedValueOnce(makeDevice());
    mockBaseDeployment();

    await service.enqueueQualifyProvision(DEVICE_ID, JOB_ID);

    expect(mockPrisma.member.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: ORG_ID,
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
      select: {
        userId: true,
        assignedRole: {
          select: {
            rolePermissions: {
              select: { permission: { select: { resource: true, action: true } } },
            },
          },
        },
      },
    });
    expect(mockPrisma.deployment.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.deployment.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ deploymentProject: { connect: { id: 'proj-1' } } }),
      }),
    );
    expect(mockProvisionService.provisionDevice).toHaveBeenCalledWith(
      DEVICE_ID,
      JOB_ID,
      'provisioning',
      expect.objectContaining({ hostname: `commission-test-${DEVICE_ID}` }),
      OS_SLUG,
      deploymentId,
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringMatching(/no BMC MAC/), JOB_ID);
  });

  it('names the test host after the BMC MAC so a re-commissioned device keeps its hostname', async () => {
    mockPrisma.device.findUnique.mockResolvedValueOnce({
      ...makeDevice(),
      interfaces: [{ macAddress: 'AA-BB-CC-DD-EE-01' }],
    });
    mockBaseDeployment();

    await service.enqueueQualifyProvision(DEVICE_ID, JOB_ID);

    expect(mockProvisionService.provisionDevice).toHaveBeenCalledWith(
      DEVICE_ID,
      JOB_ID,
      'provisioning',
      expect.objectContaining({ hostname: 'commission-test-aabbccddee01' }),
      OS_SLUG,
      'dep-1',
    );
    expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringMatching(/no BMC MAC/), expect.anything());
  });

  it('falls back to the device id and warns when the BMC reports a non-MAC identifier', async () => {
    mockPrisma.device.findUnique.mockResolvedValueOnce({
      ...makeDevice(),
      interfaces: [{ macAddress: '00:02:c9:03:00:1a:2b:3c' }],
    });
    mockBaseDeployment();

    await service.enqueueQualifyProvision(DEVICE_ID, JOB_ID);

    expect(mockProvisionService.provisionDevice).toHaveBeenCalledWith(
      DEVICE_ID,
      JOB_ID,
      'provisioning',
      expect.objectContaining({ hostname: `commission-test-${DEVICE_ID}` }),
      OS_SLUG,
      'dep-1',
    );
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringMatching(/no BMC MAC/), JOB_ID);
  });

  it('keeps the oldest BMC MAC when a BMC swap leaves two live IPMI interfaces', async () => {
    mockPrisma.device.findUnique.mockResolvedValueOnce({
      ...makeDevice(),
      interfaces: [{ macAddress: 'AA-BB-CC-DD-EE-01' }, { macAddress: 'AA-BB-CC-DD-EE-02' }],
    });
    mockBaseDeployment();

    await service.enqueueQualifyProvision(DEVICE_ID, JOB_ID);

    expect(mockProvisionService.provisionDevice).toHaveBeenCalledWith(
      DEVICE_ID,
      JOB_ID,
      'provisioning',
      expect.objectContaining({ hostname: 'commission-test-aabbccddee01' }),
      OS_SLUG,
      'dep-1',
    );
  });

  it('reads only the oldest live IPMI BMC interface for the hostname', async () => {
    mockPrisma.device.findUnique.mockResolvedValueOnce(makeDevice());
    mockBaseDeployment();

    await service.enqueueQualifyProvision(DEVICE_ID, JOB_ID);

    expect(mockPrisma.device.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          interfaces: {
            where: { type: InterfaceType.IPMI_BMC, deletedAt: null },
            orderBy: { createdAt: 'asc' },
            select: { macAddress: true },
          },
        }),
      }),
    );
  });

  it("links the qualify deployment to the zone org's default project when the device has no supplier", async () => {
    mockPrisma.device.findUnique.mockResolvedValueOnce({
      ...makeDevice(),
      supplierId: null,
      zone: { organizationId: 'org-zone' },
    });
    mockLayerFindUnique.mockResolvedValueOnce({ id: 'layer-base', slug: OS_SLUG, kind: LayerKind.BASE });
    mockPrisma.member.findMany.mockResolvedValueOnce([makeOwnerMember()]);
    mockPrisma.deployment.create.mockResolvedValueOnce({ id: 'dep-1' });
    const findOrCreateSpy = vi
      .spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped')
      .mockResolvedValue({ id: 'proj-zone' } as any);

    await service.enqueueQualifyProvision(DEVICE_ID, JOB_ID);

    expect(findOrCreateSpy).toHaveBeenCalledWith('org-zone');
  });

  it('creates no deployment and dispatches nothing when the default project cannot be resolved', async () => {
    const failure = new Error('project lookup failed');
    mockPrisma.device.findUnique.mockResolvedValueOnce(makeDevice());
    mockLayerFindUnique.mockResolvedValueOnce({ id: 'layer-base', slug: OS_SLUG, kind: LayerKind.BASE });
    mockPrisma.member.findMany.mockResolvedValueOnce([makeOwnerMember()]);
    vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped').mockRejectedValue(failure);

    await expect(service.enqueueQualifyProvision(DEVICE_ID, JOB_ID)).rejects.toBe(failure);
    expect(mockPrisma.deployment.create).not.toHaveBeenCalled();
    expect(mockLifecyclePrep.prepareForProvision).not.toHaveBeenCalled();
    expect(mockProvisionService.provisionDevice).not.toHaveBeenCalled();
    expect(mockClaim.release).toHaveBeenCalledWith(DEVICE_ID, 'claim-1');
  });

  it('creates the deployment under the device claim and releases it before it dispatches', async () => {
    mockPrisma.device.findUnique.mockResolvedValueOnce(makeDevice());
    mockBaseDeployment();

    await service.enqueueQualifyProvision(DEVICE_ID, JOB_ID);

    const order = [
      mockClaim.acquireWithin.mock.invocationCallOrder[0],
      mockLifecyclePrep.readServerLifecycle.mock.invocationCallOrder[0],
      mockOpenDeprovision.mock.invocationCallOrder[0],
      mockPrisma.deployment.create.mock.invocationCallOrder[0],
      mockClaim.release.mock.invocationCallOrder[0],
      mockLifecyclePrep.prepareForProvision.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it.each([ServerLifecycleStatus.DEPROVISIONING, ServerLifecycleStatus.INVENTORY])(
    'creates and dispatches nothing when another request moved the server to %s',
    async (lifecycleStatus) => {
      mockPrisma.device.findUnique.mockResolvedValueOnce(makeDevice());
      mockLifecyclePrep.readServerLifecycle.mockResolvedValueOnce(lifecycleStatus);

      await expect(service.enqueueQualifyProvision(DEVICE_ID, JOB_ID)).resolves.toBeNull();

      expect(mockPrisma.deployment.create).not.toHaveBeenCalled();
      expect(mockProvisionService.provisionDevice).not.toHaveBeenCalled();
      expect(mockClaim.release).toHaveBeenCalledWith(DEVICE_ID, 'claim-1');
    },
  );

  it.each([
    ['the claim never frees', () => mockClaim.acquireWithin.mockResolvedValueOnce(null)],
    ['a deprovision is open on the server', () => vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValueOnce(jobAt(LifecycleJobPhase.REQUESTED, JobType.Deprovision))],
  ])('fails without a deployment when %s', async (_case, occupy) => {
    mockPrisma.device.findUnique.mockResolvedValueOnce(makeDevice());
    occupy();

    await expect(service.enqueueQualifyProvision(DEVICE_ID, JOB_ID)).rejects.toBeInstanceOf(ConflictException);

    expect(mockPrisma.deployment.create).not.toHaveBeenCalled();
  });
});
