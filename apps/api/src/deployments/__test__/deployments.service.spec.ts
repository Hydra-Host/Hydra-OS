import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { ActiveRecordRegistry, DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE } from '@repo/active-record';
import { type OperatingSystemSlug, type ReprovisionDiskLayout } from '@repo/api-client';
import { DeploymentType, InterruptibleClaimStatus, JobType, RequestSource, TeeCapability } from '@repo/database';
import { LifecycleJobRecord } from '@repo/lifecycle';
import { randomUUID } from 'crypto';
import { CloudInitTemplatesService } from 'src/cloud-init-templates/cloud-init-templates.service';
import { ContextService } from 'src/common/context/context.service';
import { createLoggerMock, createLoggerProvidersForTest } from 'src/common/logger-test-utils';
import { ConfigAtomWriter } from 'src/common/redis/config-atom-writer.service';
import { BaremetalRecord } from 'src/devices/baremetal.record';
import { LifecycleService } from 'src/lifecycle/lifecycle.service';
import { MaintenanceGateService } from 'src/lifecycle/maintenance-gate.service';
import {
  mockDemandOrganization,
  mockDeployment,
  mockDeploymentLifecycleActionWithUser,
  mockDevice,
  mockDeviceMetadata,
  mockRescueLiveOs,
  mockReservation,
  mockSshKeys,
  mockSupplyOrganization,
  mockSupplyOrganizationMembership,
  mockUser,
} from 'src/prisma/fixtures';
import { PrismaClient } from 'src/prisma/prisma.client';
import { CloudInitProcessor } from '@repo/lifecycle/cloud-init';
import { ProvisionValidatorService } from 'src/provision/processors';
import { WebhookDeliveryService } from 'src/webhook/webhook-delivery.service';
import { WebhookRepository } from 'src/webhook/webhook.repository';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LiveOsReader } from 'src/zctrl/device-record/live-os.reader';
import { ZctrlPowerControlService } from 'src/zctrl/lifecycle/power-control.service';
import { ServerTokenService } from 'src/zctrl/server-token/server-token.service';
import { SolLogService } from 'src/zctrl/sol-logs/sol-log.service';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { DeploymentProjectRecord } from '../deployment-project.record';
import { DeploymentPresenter } from '../deployment.presenter';
import { DeploymentRecord } from '../deployment.record';
import { RescueModeService } from '../rescue-mode.service';
import { DeploymentsService } from '../services/deployments.service';
import { DeploymentAggregate } from '../types/deployments.types';
import { createMockDeploymentAggregate } from './fixtures';

vi.mock('@repo/layers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/layers')>()),
  buildCustomizationCatalog: vi.fn(async () => ({ bases: [], componentsByBase: {} })),
  resolveZoneBuildId: vi.fn(async () => null),
  hydrateCustomizationCatalogs: vi.fn(async () => undefined),
}));

import { buildCustomizationCatalog, hydrateCustomizationCatalogs, LayerRecord, resolveZoneBuildId } from '@repo/layers';

function createMockRecord(data: Record<string, unknown> = {}) {
  return {
    data: {
      id: mockDeployment.id,
      isLocked: false,
      deviceId: mockDevice.id,
      ...data,
    },
    save: vi.fn().mockResolvedValue(undefined),
    rename: vi.fn().mockReturnThis(),
    lock: vi.fn().mockReturnThis(),
    unlock: vi.fn().mockReturnThis(),
    toggleLock: vi.fn().mockImplementation(function (this: any) {
      this.data.isLocked = !this.data.isLocked;
      return this;
    }),
    endDeployment: vi.fn().mockReturnThis(),
    setScheduledInterruptionTime: vi.fn().mockReturnThis(),
    updateBaseLayer: vi.fn().mockReturnThis(),
    updateCustomIpxeScript: vi.fn().mockReturnThis(),
    updateSshKeys: vi.fn().mockResolvedValue(undefined),
    setRescueLayer: vi.fn().mockReturnThis(),
    isDirty: false,
    state: 'persisted',
  };
}

describe('DeploymentsService', () => {
  let service: DeploymentsService;
  let mockContextService: ContextService;
  let mockServerTokenWrite: Mock;
  let mockRebootDevice: Mock;
  let mockDeviceRecordWrite: Mock;
  let mockResolveZoneContext: Mock;
  let mockConfigAtomSetString: Mock;
  let mockConfigAtomDelKey: Mock;
  let mockLoggerWarn: Mock;
  let mockLoggerLog: Mock;
  let mockLoggerError: Mock;
  let deploymentsLoggerWarn: Mock;
  let rescueModeService: RescueModeService;
  let contextOrganizationId: string;

  const mockLifecycleService: {
    requestReboot: Mock;
    requestPowerControl: Mock;
    requestDeprovision: Mock;
    requestReprovision: Mock;
  } = {
    requestReboot: vi.fn(),
    requestPowerControl: vi.fn(),
    requestDeprovision: vi.fn(),
    requestReprovision: vi.fn(),
  };

  const mockSolLogService = {
    getLogsForPlan: vi.fn(),
  };

  const mockWebhookDeliveryService = {
    scheduleDelivery: vi.fn().mockResolvedValue({}),
  };

  const mockWebhookRepository = {
    findMany: vi.fn().mockResolvedValue([]),
  };

  const mockPrismaClient = {
    job: {
      findMany: vi.fn(),
    },
    interruptibleClaim: {
      findMany: vi.fn(),
    },
    device: { findUnique: vi.fn() },
    deviceMaintenance: { findFirst: vi.fn() },
    zoneMaintenance: { findFirst: vi.fn() },
  };

  const mockDeploymentKeys = mockSshKeys.map((key) => ({
    id: key.id,
    sshKeyId: key.id,
    deploymentId: mockDeployment.id,
    sshKey: {
      ...key,
      user: {
        ...mockUser,
        members: [mockSupplyOrganizationMembership],
      },
    },
  })) as DeploymentAggregate['deploymentKeys'];

  const mockCloudInitProcessor = {
    process: vi.fn().mockReturnValue(null),
    parseYaml: vi.fn(),
    encodeToBase64: vi.fn(),
  };

  const mockProvisionValidatorService: {
    validateMountpoint: Mock;
    validateDiskLayouts: Mock;
    validateDiskGroupHomogeneity: Mock;
    validateDiskGroupSizeLimits: Mock;
    validate: Mock;
    validateIpxeRequirements: Mock;
    validateCustomizations: Mock;
  } = {
    validateMountpoint: vi.fn(),
    validateDiskLayouts: vi.fn(),
    validateDiskGroupHomogeneity: vi.fn(),
    validateDiskGroupSizeLimits: vi.fn(),
    validate: vi.fn(),
    validateIpxeRequirements: vi.fn(),
    validateCustomizations: vi.fn().mockResolvedValue(undefined),
  };

  beforeEach(async () => {
    ActiveRecordRegistry.configureForTest({ deployment: {}, deploymentLifecycleAction: {}, deploymentProject: {} });

    mockServerTokenWrite = vi.fn().mockResolvedValue({ cipher: 'c', signature: 's' });
    mockRebootDevice = vi.fn().mockResolvedValue(undefined);
    mockDeviceRecordWrite = vi.fn().mockResolvedValue({ written: true });
    mockResolveZoneContext = vi.fn().mockResolvedValue({ zoneId: 'zone-1' });
    mockConfigAtomSetString = vi.fn().mockResolvedValue(undefined);
    mockConfigAtomDelKey = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue({ id: randomUUID() } as never);
    mockPrismaClient.device.findUnique.mockReset().mockResolvedValue({ zoneId: 'zone-1' });
    mockPrismaClient.deviceMaintenance.findFirst.mockReset().mockResolvedValue(null);
    mockPrismaClient.zoneMaintenance.findFirst.mockReset().mockResolvedValue(null);
    contextOrganizationId = mockSupplyOrganization.id;

    mockContextService = {
      get organizationId() {
        return contextOrganizationId;
      },
      get userId() {
        return mockUser.id;
      },
      get requestSource() {
        return RequestSource.UI;
      },
      get requireRequestId() {
        return 'test-request-id';
      },
      requirePermission: vi.fn(),
    } as unknown as ContextService;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeploymentsService,
        RescueModeService,
        MaintenanceGateService,
        { provide: PrismaClient, useValue: mockPrismaClient },
        { provide: LifecycleService, useValue: mockLifecycleService },
        { provide: SolLogService, useValue: mockSolLogService },
        { provide: WebhookDeliveryService, useValue: mockWebhookDeliveryService },
        { provide: WebhookRepository, useValue: mockWebhookRepository },
        { provide: ZctrlPowerControlService, useValue: { rebootDevice: mockRebootDevice } },
        { provide: ServerTokenService, useValue: { writeForDeviceBestEffort: mockServerTokenWrite } },
        { provide: DeviceRecordPublisher, useValue: { writeForDevice: mockDeviceRecordWrite } },
        {
          provide: LiveOsReader,
          useValue: { forDevice: vi.fn().mockResolvedValue({ slug: 'brokkr-live', source: 'default' }) },
        },
        { provide: DeviceContextService, useValue: { resolveZoneContext: mockResolveZoneContext } },
        {
          provide: ConfigAtomWriter,
          useValue: { setString: mockConfigAtomSetString, delKey: mockConfigAtomDelKey },
        },
        { provide: ContextService, useValue: mockContextService },
        { provide: CloudInitProcessor, useValue: mockCloudInitProcessor },
        { provide: ProvisionValidatorService, useValue: mockProvisionValidatorService },
        {
          provide: CloudInitTemplatesService,
          useValue: {
            resolveAndSave: vi
              .fn()
              .mockImplementation((p: { cloudInit?: unknown }) => Promise.resolve(p.cloudInit ?? null)),
          },
        },
        { provide: 'LoggerServiceRescueModeService', useValue: createLoggerMock() },
        ...createLoggerProvidersForTest(),
      ],
    }).compile();

    service = module.get<DeploymentsService>(DeploymentsService);
    rescueModeService = module.get(RescueModeService);

    const deploymentsLogger = module.get<{ warn: Mock; log: Mock; error: Mock }>('LoggerServiceDeploymentsService');
    const rescueLogger = module.get<{ warn: Mock; log: Mock; error: Mock }>('LoggerServiceRescueModeService');
    mockLoggerWarn = rescueLogger.warn;
    mockLoggerLog = rescueLogger.log;
    mockLoggerError = deploymentsLogger.error;
    deploymentsLoggerWarn = deploymentsLogger.warn;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createDeployment', () => {
    const baseCreateData = {
      nickname: 'Test Deployment',
      customIpxeScript: false,
      sshKeyIds: mockSshKeys.map((sshKey) => sshKey.id),
      deviceId: mockDevice.id,
      baseLayerId: 'layer-123',
      deployerId: mockUser.id,
      customerId: mockSupplyOrganization.id,
      type: DeploymentType.SELF_SERVICE,
      reservationId: mockReservation.id,
      source: RequestSource.UI,
    };

    it('answers the 409 the record raises when the active-nickname index rejects the name', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped').mockResolvedValue({ id: 'p-1' } as any);
      vi.spyOn(DeploymentRecord, 'createWithRelations').mockRejectedValue(
        new ConflictException(DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE),
      );

      await expect(service.createDeployment(baseCreateData)).rejects.toThrow(DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE);
    });

    it('lets any other create failure through unchanged', async () => {
      vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped').mockResolvedValue({ id: 'p-1' } as any);
      const failure = new Error('connection reset');
      vi.spyOn(DeploymentRecord, 'createWithRelations').mockRejectedValue(failure);

      await expect(service.createDeployment(baseCreateData)).rejects.toBe(failure);
    });

    it("threads the org's existing default project id into the deployment", async () => {
      const createSpy = vi.spyOn(DeploymentRecord, 'createWithRelations').mockResolvedValue({} as any);
      const findOrCreateSpy = vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped').mockResolvedValue({
        id: 'default-project-123',
      } as any);

      await service.createDeployment(baseCreateData);

      expect(findOrCreateSpy).toHaveBeenCalledWith(baseCreateData.customerId);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          ...baseCreateData,
          projectId: 'default-project-123',
        }),
      );
    });

    it('auto-creates a default project for the org when none exists and threads its id', async () => {
      const createSpy = vi.spyOn(DeploymentRecord, 'createWithRelations').mockResolvedValue({} as any);
      const findOrCreateSpy = vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped').mockResolvedValue({
        id: 'auto-created-project-456',
      } as any);

      await service.createDeployment(baseCreateData);

      expect(findOrCreateSpy).toHaveBeenCalledWith(baseCreateData.customerId);
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          ...baseCreateData,
          projectId: 'auto-created-project-456',
        }),
      );
    });

    it('uses an explicitly supplied projectId after verifying it belongs to the org', async () => {
      const createSpy = vi.spyOn(DeploymentRecord, 'createWithRelations').mockResolvedValue({} as any);
      const findOrCreateSpy = vi.spyOn(DeploymentProjectRecord, 'findOrCreateDefaultUnscoped');
      const ownershipSpy = vi
        .spyOn(DeploymentProjectRecord, 'findActiveByIdUnscoped')
        .mockResolvedValue({ id: 'explicit-project-789' } as any);

      const createData = { ...baseCreateData, projectId: 'explicit-project-789' };
      await service.createDeployment(createData);

      expect(ownershipSpy).toHaveBeenCalledWith('explicit-project-789', baseCreateData.customerId);
      expect(findOrCreateSpy).not.toHaveBeenCalled();
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          ...createData,
          projectId: 'explicit-project-789',
        }),
      );
    });

    it('rejects a supplied projectId that belongs to another organization', async () => {
      const createSpy = vi.spyOn(DeploymentRecord, 'createWithRelations').mockResolvedValue({} as any);
      vi.spyOn(DeploymentProjectRecord, 'findActiveByIdUnscoped').mockResolvedValue(null as any);

      const createData = { ...baseCreateData, projectId: 'foreign-project-000' };

      await expect(service.createDeployment(createData)).rejects.toBeInstanceOf(NotFoundException);
      expect(createSpy).not.toHaveBeenCalled();
    });
  });

  describe('getDeploymentByDeviceId', () => {
    it('should return aggregate for authorized user', async () => {
      const mockAggregate = { id: 'dep-1' } as any;
      vi.spyOn(DeploymentRecord, 'findAggregateByDeviceId').mockResolvedValue(mockAggregate);

      const result = await service.getDeploymentByDeviceId('device-uuid-1');
      expect(result).toBe(mockAggregate);
    });

    it('should throw NotFoundException when not found', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateByDeviceId').mockResolvedValue(null);
      await expect(service.getDeploymentByDeviceId('device-uuid-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('getDeploymentById', () => {
    const aggregateWithDevice = {
      id: 'dep-1',
      server: { device: {}, teeEnabled: false },
      deploymentProject: { id: 'p-1', name: 'Test Project', isDefault: false },
    } as any;

    it('presents undefined OS names when baseLayer and rescueLayer are null', async () => {
      const nullLayerAggregate = createMockDeploymentAggregate({
        baseLayerId: null,
        baseLayer: null,
        rescueLayerId: null,
        rescueLayer: null,
        lifecycleActions: [mockDeploymentLifecycleActionWithUser],
      });

      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(nullLayerAggregate);
      const result = await service.getDeploymentById('dep-1');

      expect(result.specs.operating_system).toBeUndefined();
      expect(result.specs.current_rescue_operating_system_name).toBeUndefined();
    });

    it('derives operating_system from baseLayer name', async () => {
      const aggregate = createMockDeploymentAggregate({
        baseLayer: {
          id: 'layer-new',
          slug: 'ubuntu-24.04',
          name: 'Ubuntu 24.04',
          family: 'base',
          kind: 'BASE',
          layerGroupId: 'group-123',
          createdAt: new Date('2023-01-01'),
          updatedAt: new Date('2023-01-01'),
        },
        lifecycleActions: [mockDeploymentLifecycleActionWithUser],
      });

      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      const result = await service.getDeploymentById('dep-1');

      expect(result.specs.operating_system).toBe('Ubuntu 24.04');
    });

    it('passes the hydrated catalog to the presenter', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregateWithDevice);
      const presenterSpy = vi.spyOn(DeploymentPresenter, 'toResponse').mockReturnValue({ id: 'formatted' } as any);

      const result = await service.getDeploymentById('dep-1');

      expect(result).toEqual({ id: 'formatted' });
      expect(presenterSpy).toHaveBeenCalledWith(aggregateWithDevice, { bases: [], componentsByBase: {} });
    });

    it('fails soft to an empty catalog when hydration throws (detail read must not 500)', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregateWithDevice);
      const presenterSpy = vi.spyOn(DeploymentPresenter, 'toResponse').mockReturnValue({ id: 'formatted' } as any);
      vi.mocked(buildCustomizationCatalog).mockRejectedValueOnce(new Error('layer table unavailable'));

      const result = await service.getDeploymentById('dep-1');

      expect(result).toEqual({ id: 'formatted' });
      expect(presenterSpy).toHaveBeenCalledWith(aggregateWithDevice, { bases: [], componentsByBase: {} });
      expect(mockLoggerError).toHaveBeenCalled();
    });

    it('propagates ConflictException from resolveZoneBuildId (business error, not fail-soft)', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregateWithDevice);
      vi.mocked(resolveZoneBuildId).mockRejectedValueOnce(new ConflictException('no ready build'));

      await expect(service.getDeploymentById('dep-1')).rejects.toThrow(ConflictException);
    });

    it('returns 404 like the list for a deployment with a null project, never 500', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...aggregateWithDevice,
        deploymentProject: null,
      });
      const presenterSpy = vi.spyOn(DeploymentPresenter, 'toResponse');

      await expect(service.getDeploymentById('dep-1')).rejects.toThrow(NotFoundException);
      expect(presenterSpy).not.toHaveBeenCalled();
      expect(deploymentsLoggerWarn).toHaveBeenCalledWith('Skipping deployment dep-1: deploymentProject is missing');
    });
  });

  describe('getDeploymentsForOrganizations', () => {
    it('skips and warns about a deployment with no project instead of failing the whole list', async () => {
      const orphan = createMockDeploymentAggregate({ id: 'dep-orphan', deploymentProject: null });
      const valid = createMockDeploymentAggregate({ id: 'dep-valid' });
      vi.spyOn(DeploymentRecord, 'findActiveAggregatesForCaller').mockResolvedValue([orphan, valid]);
      const presenterSpy = vi.spyOn(DeploymentPresenter, 'toResponse').mockReturnValue({ id: 'formatted' } as any);

      const result = await service.getDeploymentsForOrganizations({});

      expect(presenterSpy).toHaveBeenCalledTimes(1);
      expect(presenterSpy).toHaveBeenCalledWith(valid, expect.anything());
      expect(result.data).toHaveLength(1);
      expect(result.meta.totalItems).toBe(1);
      expect(deploymentsLoggerWarn).toHaveBeenCalledTimes(1);
      expect(deploymentsLoggerWarn).toHaveBeenCalledWith(expect.stringContaining('dep-orphan'));
    });

    it('hydrates catalogs once for the batch and hands each deployment its own catalog', async () => {
      const first = createMockDeploymentAggregate({ id: 'dep-a' });
      const second = createMockDeploymentAggregate({ id: 'dep-b' });
      const catalogFor = (id: string) => ({
        bases: [{ id, slug: id, name: id, family: 'base' }],
        componentsByBase: {},
      });
      vi.spyOn(DeploymentRecord, 'findActiveAggregatesForCaller').mockResolvedValue([first, second]);
      vi.mocked(hydrateCustomizationCatalogs).mockClear();
      vi.mocked(hydrateCustomizationCatalogs).mockImplementationOnce(async (devices) => {
        devices.forEach((d, i) => {
          d.customizationCatalog = catalogFor(i === 0 ? 'cat-a' : 'cat-b');
        });
      });
      const presenterSpy = vi.spyOn(DeploymentPresenter, 'toResponse').mockReturnValue({ id: 'formatted' } as any);

      await service.getDeploymentsForOrganizations({});

      expect(hydrateCustomizationCatalogs).toHaveBeenCalledTimes(1);
      expect(vi.mocked(hydrateCustomizationCatalogs).mock.calls[0][1]).toMatchObject({ failSoftZoneResolution: true });
      expect(presenterSpy).toHaveBeenCalledWith(first, catalogFor('cat-a'));
      expect(presenterSpy).toHaveBeenCalledWith(second, catalogFor('cat-b'));
    });

    it('drops a deployment with no project from the page and its count, never 500', async () => {
      const presentable = createMockDeploymentAggregate({ id: 'dep-a' });
      const orphan = createMockDeploymentAggregate({
        id: 'dep-orphan',
        deploymentProjectId: null,
        deploymentProject: null,
      });
      vi.spyOn(DeploymentRecord, 'findActiveAggregatesForCaller').mockResolvedValue([presentable, orphan]);
      const presenterSpy = vi.spyOn(DeploymentPresenter, 'toResponse').mockReturnValue({ id: 'formatted' } as any);

      const result = await service.getDeploymentsForOrganizations({});

      expect(result.meta.totalItems).toBe(1);
      expect(result.data).toHaveLength(1);
      expect(presenterSpy).toHaveBeenCalledTimes(1);
      expect(presenterSpy).toHaveBeenCalledWith(presentable, expect.anything());
      expect(deploymentsLoggerWarn).toHaveBeenCalledWith(
        'Skipping deployment dep-orphan: deploymentProject is missing',
      );
    });

    it('still lists deployments with empty catalogs when hydration throws', async () => {
      const aggregate = createMockDeploymentAggregate({ id: 'dep-a' });
      vi.spyOn(DeploymentRecord, 'findActiveAggregatesForCaller').mockResolvedValue([aggregate]);
      vi.mocked(hydrateCustomizationCatalogs).mockRejectedValueOnce(new Error('layer table unavailable'));
      const presenterSpy = vi.spyOn(DeploymentPresenter, 'toResponse').mockReturnValue({ id: 'formatted' } as any);

      const result = await service.getDeploymentsForOrganizations({});

      expect(result.data).toHaveLength(1);
      expect(presenterSpy).toHaveBeenCalledWith(aggregate, { bases: [], componentsByBase: {} });
    });

    it('should return presenter-formatted deployments', async () => {
      const mockAggregate = {
        ...mockDeployment,
        deploymentKeys: mockDeploymentKeys,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
        deployer: mockUser,
        customer: mockSupplyOrganization,
        reservation: mockReservation,
        lifecycleActions: [mockDeploymentLifecycleActionWithUser],
        lifecycleRequests: [],
        deviceDiagnostics: [],
        deploymentProject: {
          id: 'p-1',
          name: 'P',
          isDefault: false,
          organizationId: 'o',
          createdAt: new Date(),
          updatedAt: new Date(),
          deletedAt: null,
        },
      } as any;

      vi.spyOn(DeploymentRecord, 'findActiveAggregatesForCaller').mockResolvedValue([mockAggregate]);
      const presenterSpy = vi.spyOn(DeploymentPresenter, 'toResponse').mockReturnValue({ id: 'formatted' } as any);

      const result = await service.getDeploymentsForOrganizations({});

      expect(result.data).toHaveLength(1);
      expect(presenterSpy).toHaveBeenCalledWith(mockAggregate, { bases: [], componentsByBase: {} });
    });

    it('filters by deployment name, case-insensitively, when search is given', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregatesForCaller').mockResolvedValue([
        createMockDeploymentAggregate({ id: 'dep-a', nickname: 'Fixture Deploy A' }),
        createMockDeploymentAggregate({ id: 'dep-b', nickname: 'Node .56 Provision' }),
      ]);

      const hit = await service.getDeploymentsForOrganizations({ page: 1, pageSize: 20, search: '.56 PROV' });
      const miss = await service.getDeploymentsForOrganizations({ page: 1, pageSize: 20, search: 'zzz-no-match' });

      expect(hit.data.map((d) => d.id)).toEqual(['dep-b']);
      expect(hit.meta.totalItems).toBe(1);
      expect(miss.data).toEqual([]);
      expect(miss.meta.totalItems).toBe(0);
    });
  });

  describe('getLogsForDeploymentJob', () => {
    const aggregate = createMockDeploymentAggregate({ customIpxeScript: true });
    let findOneUnscoped: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      mockSolLogService.getLogsForPlan.mockReset();
      mockPrismaClient.job.findMany.mockReset();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      findOneUnscoped = vi.spyOn(LifecycleJobRecord, 'findOneUnscoped').mockResolvedValue(null);
    });

    it('reads SOL logs from Redis using the zone prefix and the newest lifecycle job of the deployment', async () => {
      const latestJobId = randomUUID();
      findOneUnscoped.mockResolvedValue({ data: { id: latestJobId } });
      mockSolLogService.getLogsForPlan.mockResolvedValue({
        entries: [{ timestamp: '2026-05-30T00:00:00.000', message: 'booting' }],
        complete: false,
      });

      const result = await service.getLogsForDeploymentJob({
        deploymentId: aggregate.id,
        jobType: JobType.Provision,
      });

      expect(findOneUnscoped).toHaveBeenCalledWith({
        where: { deploymentId: aggregate.id, jobType: JobType.Provision },
        orderBy: { createdAt: 'desc' },
      });
      expect(mockResolveZoneContext).toHaveBeenCalledWith(aggregate.server.device.id);
      expect(mockSolLogService.getLogsForPlan).toHaveBeenCalledWith('zone-1', latestJobId);
      expect(result).toEqual({
        success: true,
        message: 'SOL log streaming in progress',
        entries: [{ timestamp: '2026-05-30T00:00:00.000', message: 'booting' }],
        complete: false,
      });
    });

    it('reports streaming complete when the zone-controller sentinel has landed', async () => {
      findOneUnscoped.mockResolvedValue({ data: { id: randomUUID() } });
      mockSolLogService.getLogsForPlan.mockResolvedValue({
        entries: [
          { timestamp: '2026-05-30T00:00:00.000', message: 'booting' },
          { timestamp: '2026-05-30T00:00:01.000', message: 'END LOG COLLECTION' },
        ],
        complete: true,
      });

      const result = await service.getLogsForDeploymentJob({
        deploymentId: aggregate.id,
        jobType: JobType.Provision,
      });

      expect(result.complete).toBe(true);
      expect(result.message).toBe('SOL log streaming complete');
    });

    it('throws NotFoundException when deployment not found', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(null);
      await expect(
        service.getLogsForDeploymentJob({ deploymentId: aggregate.id, jobType: JobType.Provision }),
      ).rejects.toThrow(NotFoundException);
      expect(findOneUnscoped).not.toHaveBeenCalled();
    });

    it('returns the log when the deployment did not use a custom iPXE script', async () => {
      const latestJobId = randomUUID();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(
        createMockDeploymentAggregate({ customIpxeScript: false }),
      );
      findOneUnscoped.mockResolvedValue({ data: { id: latestJobId } });
      mockSolLogService.getLogsForPlan.mockResolvedValue({ entries: [], complete: false });

      const result = await service.getLogsForDeploymentJob({
        deploymentId: aggregate.id,
        jobType: JobType.Provision,
      });

      expect(mockSolLogService.getLogsForPlan).toHaveBeenCalledWith('zone-1', latestJobId);
      expect(result.success).toBe(true);
    });

    it('throws NotFoundException when the deployment has no lifecycle job of that type', async () => {
      await expect(
        service.getLogsForDeploymentJob({ deploymentId: aggregate.id, jobType: JobType.Provision }),
      ).rejects.toThrow(new NotFoundException('No jobs found for deployment'));
      expect(mockSolLogService.getLogsForPlan).not.toHaveBeenCalled();
    });

    it('ignores a legacy device-keyed job row and reports no jobs for the deployment', async () => {
      mockPrismaClient.job.findMany.mockResolvedValue([
        {
          id: randomUUID(),
          jobType: JobType.Provision,
          deviceId: aggregate.server.device.id,
          createdAt: new Date(),
        },
      ]);

      await expect(
        service.getLogsForDeploymentJob({ deploymentId: aggregate.id, jobType: JobType.Provision }),
      ).rejects.toThrow(new NotFoundException('No jobs found for deployment'));
      expect(mockPrismaClient.job.findMany).not.toHaveBeenCalled();
      expect(mockSolLogService.getLogsForPlan).not.toHaveBeenCalled();
    });

    it('resolves a deprovision log through the lifecycle job of the deployment', async () => {
      const latestJobId = randomUUID();
      findOneUnscoped.mockResolvedValue({ data: { id: latestJobId } });
      mockSolLogService.getLogsForPlan.mockResolvedValue({ entries: [], complete: true });

      const result = await service.getLogsForDeploymentJob({
        deploymentId: aggregate.id,
        jobType: JobType.Deprovision,
      });

      expect(findOneUnscoped).toHaveBeenCalledWith({
        where: { deploymentId: aggregate.id, jobType: JobType.Deprovision },
        orderBy: { createdAt: 'desc' },
      });
      expect(mockSolLogService.getLogsForPlan).toHaveBeenCalledWith('zone-1', latestJobId);
      expect(result.complete).toBe(true);
    });
  });

  describe('rebootDirectProvisionDevice', () => {
    const rebootAggregate = () =>
      ({
        ...mockDeployment,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
        isLocked: false,
      }) as any;

    it('reboots via the lifecycle engine', async () => {
      const agg = rebootAggregate();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(agg);
      mockLifecycleService.requestReboot.mockResolvedValue({ data: { id: 'job-1' } });

      const result = await service.rebootDirectProvisionDevice(mockDeployment.id);

      expect(mockLifecycleService.requestReboot).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: agg.server.device.id, deploymentId: mockDeployment.id }),
      );
      expect(mockLifecycleService.requestReboot.mock.lastCall).toHaveLength(1);
      expect(mockContextService.requirePermission).toHaveBeenCalledWith('device', 'power-control');
      expect(result).toEqual({ data: { id: 'job-1' } });
    });

    it('throws NotFoundException when deployment not found', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(null);
      await expect(service.rebootDirectProvisionDevice(mockDeployment.id)).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when locked', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...rebootAggregate(),
        isLocked: true,
      } as any);
      await expect(service.rebootDirectProvisionDevice(mockDeployment.id)).rejects.toThrow(BadRequestException);
    });
  });

  describe('powerControlDevice', () => {
    it('should control device power', async () => {
      const mockAggregate = {
        ...mockDeployment,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
        isLocked: false,
      } as any;

      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(mockAggregate);
      mockLifecycleService.requestPowerControl.mockResolvedValue({ data: { id: 'job-1' } });

      const result = await service.powerControlDevice(mockDeployment.id, { operation: 'off' });
      expect(mockContextService.requirePermission).toHaveBeenCalledWith('device', 'power-control');

      expect(mockLifecycleService.requestPowerControl).toHaveBeenCalledWith(
        expect.objectContaining({
          operation: 'off',
          deviceId: mockAggregate.server.device.id,
          deploymentId: mockDeployment.id,
        }),
      );
      expect(mockLifecycleService.requestPowerControl.mock.lastCall).toHaveLength(1);
      expect(result).toEqual({ data: { id: 'job-1' } });
    });

    it('should throw NotFoundException when deployment not found', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(null);
      await expect(service.powerControlDevice(mockDeployment.id, { operation: 'off' })).rejects.toThrow(
        NotFoundException,
      );
    });

    it('should throw BadRequestException when locked', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeployment,
        isLocked: true,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any);
      await expect(service.powerControlDevice(mockDeployment.id, { operation: 'off' })).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('deprovisionDirectProvisionDevice', () => {
    it('should deprovision device', async () => {
      const agg = {
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any;
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(agg);
      mockLifecycleService.requestDeprovision.mockResolvedValue({ data: { id: 'job-1' } });

      const result = await service.deprovisionDirectProvisionDevice(mockDeployment.id);
      expect(mockLifecycleService.requestDeprovision).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: agg.server.device.id }),
      );
      expect(result).toEqual({ data: { id: 'job-1' } });
    });

    it('should throw NotFoundException when not found', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(null);
      await expect(service.deprovisionDirectProvisionDevice(mockDeployment.id)).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException when locked', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeployment,
        isLocked: true,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any);
      await expect(service.deprovisionDirectProvisionDevice(mockDeployment.id)).rejects.toThrow(BadRequestException);
    });
  });

  describe('updateDeploymentNickname', () => {
    it('should rename via DeploymentRecord and return presenter response', async () => {
      const record = createMockRecord({ deploymentProjectId: 'p-1', customerId: 'customer-1', id: 'dep-1' });
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        id: 'dep-1',
        deploymentProject: { id: 'p-1' },
      } as any);
      vi.spyOn(DeploymentPresenter, 'toResponse').mockReturnValue({ id: 'formatted' } as any);

      const result = await service.updateDeploymentNickname(mockDeployment.id, { name: 'New Name' });

      expect(record.rename).toHaveBeenCalledWith('New Name');
      expect(record.save).toHaveBeenCalled();
      expect(result).toEqual({ id: 'formatted' });
    });

    it('answers the 409 the record save raises for a taken name, without reading the renamed deployment', async () => {
      const record = createMockRecord({ deploymentProjectId: 'p-1', customerId: 'customer-1', id: 'dep-1' });
      record.save.mockRejectedValue(new ConflictException(DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE));
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);
      const aggregateSpy = vi.spyOn(DeploymentRecord, 'findActiveAggregateById');

      const error = await service.updateDeploymentNickname(mockDeployment.id, { name: 'Taken' }).catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error).toHaveProperty('message', DEPLOYMENT_NICKNAME_CONFLICT_MESSAGE);
      expect(aggregateSpy).not.toHaveBeenCalled();
    });

    it('lets a non-conflict save failure through unchanged', async () => {
      const record = createMockRecord({ deploymentProjectId: 'p-1', customerId: 'customer-1', id: 'dep-1' });
      const failure = new Error('connection reset');
      record.save.mockRejectedValue(failure);
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);

      await expect(service.updateDeploymentNickname(mockDeployment.id, { name: 'Free' })).rejects.toBe(failure);
    });

    it('should throw NotFoundException when not found', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(null);
      await expect(service.updateDeploymentNickname(mockDeployment.id, { name: 'New' })).rejects.toThrow(
        NotFoundException,
      );
    });

    it('returns 404 without renaming a deployment that has no project', async () => {
      const record = createMockRecord({ deploymentProjectId: null });
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);
      const aggregateSpy = vi.spyOn(DeploymentRecord, 'findActiveAggregateById');

      await expect(service.updateDeploymentNickname(mockDeployment.id, { name: 'New Name' })).rejects.toThrow(
        NotFoundException,
      );
      expect(record.rename).not.toHaveBeenCalled();
      expect(record.save).not.toHaveBeenCalled();
      expect(aggregateSpy).not.toHaveBeenCalled();
    });
  });

  describe('reprovisionDirectProvisionDeployment', () => {
    it('reads the device unscoped so a customer outside the supplier organization can reprovision', async () => {
      const mockAggregate = {
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any;

      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(mockAggregate);
      const scoped = vi.spyOn(BaremetalRecord, 'findByDeviceId');
      const unscoped = vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue({
        data: { deletedAt: null },
      } as unknown as BaremetalRecord);
      mockLifecycleService.requestReprovision.mockResolvedValue({ id: 'job-1' } as any);

      const result = await service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
        deploymentName: 'Test',
        operatingSystem: 'ubuntu-focal-hpc' as OperatingSystemSlug,
        sshKeyIds: ['key-1'],
        diskLayouts: [],
      });

      expect(mockLifecycleService.requestReprovision).toHaveBeenCalledWith(
        expect.objectContaining({
          deviceId: mockAggregate.server.device.id,
          operatingSystemSlug: 'ubuntu-focal-hpc',
          sshKeyIds: ['key-1'],
          customizations: null,
          tee: false,
        }),
      );
      expect(mockLifecycleService.requestReprovision.mock.lastCall).toHaveLength(1);
      expect(result).toEqual({ id: 'job-1' });
      expect(unscoped).toHaveBeenCalledWith(mockAggregate.server.device.id, { includeDeleted: true });
      expect(scoped).not.toHaveBeenCalled();
    });

    it('forwards the device storageDrives to the homogeneity check', async () => {
      const storageDrives = [{ id: 'drive-1', name: 'nvme0n1' }];
      const diskLayouts: ReprovisionDiskLayout[] = [
        { config: 'lvm', format: 'ext4', mountpoint: '/', diskType: 'nvme', disks: ['nvme0n1'], wipe: true },
      ];
      const mockAggregate = {
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any;

      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(mockAggregate);
      vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue({
        data: { deletedAt: null, storageDrives },
      } as unknown as BaremetalRecord);
      mockLifecycleService.requestReprovision.mockResolvedValue({ id: 'job-1' } as any);

      await service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
        deploymentName: 'Test',
        operatingSystem: 'ubuntu-focal-hpc' as OperatingSystemSlug,
        sshKeyIds: ['key-1'],
        diskLayouts,
      });

      expect(mockProvisionValidatorService.validateDiskLayouts).toHaveBeenCalledWith(diskLayouts, 'reprovision');
      expect(mockProvisionValidatorService.validateDiskGroupHomogeneity).toHaveBeenCalledWith(
        diskLayouts,
        storageDrives,
      );
      expect(mockProvisionValidatorService.validateDiskGroupSizeLimits).toHaveBeenCalledWith(
        diskLayouts,
        storageDrives,
      );
    });

    it('should throw NotFoundException when not found', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(null);
      await expect(
        service.reprovisionDirectProvisionDeployment('123', {
          deploymentName: 'Test',
          operatingSystem: 'ubuntu-focal-hpc' as OperatingSystemSlug,
          sshKeyIds: ['k'],
          diskLayouts: [],
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException when locked', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeployment,
        isLocked: true,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any);
      await expect(
        service.reprovisionDirectProvisionDeployment('123', {
          deploymentName: 'Test',
          operatingSystem: 'ubuntu-focal-hpc' as OperatingSystemSlug,
          sshKeyIds: ['k'],
          diskLayouts: [],
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects a soft-deleted (decommissioned) device and does not reprovision', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any);
      vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue({
        data: { deletedAt: new Date() },
      } as unknown as BaremetalRecord);
      mockLifecycleService.requestReprovision.mockClear();

      await expect(
        service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
          deploymentName: 'Test',
          operatingSystem: 'ubuntu-focal-hpc' as OperatingSystemSlug,
          sshKeyIds: ['k'],
          diskLayouts: [],
        }),
      ).rejects.toThrow(BadRequestException);
      expect(mockLifecycleService.requestReprovision).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the device record is missing and does not reprovision', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any);
      vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue(null);
      mockLifecycleService.requestReprovision.mockClear();

      await expect(
        service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
          deploymentName: 'Test',
          operatingSystem: 'ubuntu-focal-hpc' as OperatingSystemSlug,
          sshKeyIds: ['k'],
          diskLayouts: [],
        }),
      ).rejects.toThrow(NotFoundException);
      expect(mockLifecycleService.requestReprovision).not.toHaveBeenCalled();
    });

    it('validates flattened customizations against the device hardware and forwards them', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any);
      vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue({
        data: {
          deletedAt: null,
          cpus: [{ model: 'EPYC', architecture: 'aarch64', coreCount: 64, threadCount: 128 }],
          gpus: [{ model: 'NVIDIA H100 80GB' }],
          server: { teeEnabled: true, teeCapable: TeeCapability.TRUE },
        },
      } as unknown as BaremetalRecord);
      mockLifecycleService.requestReprovision.mockResolvedValue({ id: 'job-1' } as any);

      await service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
        deploymentName: 'Test',
        operatingSystem: 'ubuntu-noble-vanilla' as OperatingSystemSlug,
        sshKeyIds: ['key-1'],
        diskLayouts: [],
        customizations: { gpuDriver: 'nvidia-driver-580', miscSoftware: ['docker', 'ollama'] },
      } as any);

      expect(mockProvisionValidatorService.validateCustomizations).toHaveBeenCalledWith(
        ['nvidia-driver-580', 'docker', 'ollama'],
        'NVIDIA H100 80GB',
        true,
        'ubuntu-noble-vanilla',
        'arm64',
        null,
      );
      expect(mockLifecycleService.requestReprovision).toHaveBeenCalledWith(
        expect.objectContaining({ customizations: ['nvidia-driver-580', 'docker', 'ollama'], tee: false }),
      );
    });

    it('forwards tee: true when explicitly set', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any);
      vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue({
        data: {
          deletedAt: null,
          cpus: [{ model: 'EPYC', architecture: 'x86_64', coreCount: 64, threadCount: 128 }],
          gpus: [{ model: 'NVIDIA H100 80GB' }],
          server: { teeEnabled: true, teeCapable: TeeCapability.TRUE },
        },
      } as unknown as BaremetalRecord);
      mockLifecycleService.requestReprovision.mockResolvedValue({ id: 'job-1' } as any);

      await service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
        deploymentName: 'Test',
        operatingSystem: 'ipxe-custom' as OperatingSystemSlug,
        sshKeyIds: ['key-1'],
        diskLayouts: [],
        tee: true,
      } as any);

      expect(mockLifecycleService.requestReprovision).toHaveBeenCalledWith(expect.objectContaining({ tee: true }));
    });

    it('forwards tee: true on a standard OS when device is TEE-capable', async () => {
      mockLifecycleService.requestReprovision.mockClear();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any);
      vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue({
        data: {
          deletedAt: null,
          cpus: [{ model: 'EPYC', architecture: 'x86_64', coreCount: 64, threadCount: 128 }],
          gpus: [{ model: 'NVIDIA H100 80GB' }],
          server: { teeEnabled: true, teeCapable: TeeCapability.TRUE },
        },
      } as unknown as BaremetalRecord);
      mockLifecycleService.requestReprovision.mockResolvedValue({ id: 'job-1' } as any);

      await service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
        deploymentName: 'Test',
        operatingSystem: 'ubuntu-noble-vanilla' as OperatingSystemSlug,
        sshKeyIds: ['key-1'],
        diskLayouts: [],
        tee: true,
      } as any);

      expect(mockLifecycleService.requestReprovision).toHaveBeenCalledWith(expect.objectContaining({ tee: true }));
    });

    it('rejects tee: true when device is not TEE-capable', async () => {
      mockLifecycleService.requestReprovision.mockClear();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any);
      vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue({
        data: {
          deletedAt: null,
          server: { teeEnabled: false, teeCapable: TeeCapability.UNVERIFIED },
        },
      } as unknown as BaremetalRecord);

      await expect(
        service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
          deploymentName: 'Test',
          operatingSystem: 'ipxe-custom' as OperatingSystemSlug,
          sshKeyIds: ['key-1'],
          diskLayouts: [],
          tee: true,
        } as any),
      ).rejects.toThrow('TEE is not supported on this device');

      expect(mockLifecycleService.requestReprovision).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'the tee flag', operatingSystem: 'ubuntu-noble-vanilla', tee: true },
      { name: 'a tee base variant', operatingSystem: 'ubuntu-noble-tee', tee: false },
    ])(
      'rejects $name when the device is TEE-capable but its first gpu is not eligible',
      async ({ operatingSystem, tee }) => {
        mockLifecycleService.requestReprovision.mockClear();
        vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue({
          ...mockDeployment,
          isLocked: false,
          server: { device: { ...mockDevice, ...mockDeviceMetadata } },
        } as any);
        vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue({
          data: {
            deletedAt: null,
            gpus: [{ model: 'NVIDIA A100 80GB' }],
            server: { teeEnabled: false, teeCapable: TeeCapability.TRUE },
          },
        } as unknown as BaremetalRecord);

        await expect(
          service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
            deploymentName: 'Test',
            operatingSystem: operatingSystem as OperatingSystemSlug,
            sshKeyIds: ['key-1'],
            diskLayouts: [],
            tee,
          } as any),
        ).rejects.toThrow('TEE is not supported on this device');

        expect(mockLifecycleService.requestReprovision).not.toHaveBeenCalled();
      },
    );

    it('propagates BadRequestException from resolveZoneBuildId on reprovision', async () => {
      const mockAggregate = {
        ...mockDeployment,
        isLocked: false,
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
      } as any;
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(mockAggregate);
      vi.spyOn(BaremetalRecord, 'findByIdUnscoped').mockResolvedValue({
        data: { deletedAt: null, zoneId: 'zone-1' },
      } as unknown as BaremetalRecord);
      vi.mocked(resolveZoneBuildId).mockRejectedValueOnce(new BadRequestException('zone deleted'));

      await expect(
        service.reprovisionDirectProvisionDeployment(mockDeployment.id, {
          deploymentName: 'Test',
          operatingSystem: 'ubuntu-focal-hpc' as OperatingSystemSlug,
          sshKeyIds: ['key-1'],
          diskLayouts: [],
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('toggleDeploymentLock', () => {
    it('should toggle lock via DeploymentRecord', async () => {
      const record = createMockRecord({ isLocked: false });
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);

      const result = await service.toggleDeploymentLock(mockDeployment.id);

      expect(record.toggleLock).toHaveBeenCalled();
      expect(record.save).toHaveBeenCalled();
      expect(result).toBe(true);
    });

    it('should throw NotFoundException when not found', async () => {
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(null);
      await expect(service.toggleDeploymentLock(mockDeployment.id)).rejects.toThrow(NotFoundException);
    });
  });

  describe('activateRescueMode', () => {
    function buildRescueAggregate() {
      return {
        ...mockDeployment,
        isLocked: false,
        rescueLayer: null,
        lifecycleActions: [],
        lifecycleJobs: [],
        server: {
          device: {
            ...mockDevice,
            ...mockDeviceMetadata,
          },
        },
        deploymentKeys: mockDeploymentKeys,
      } as any;
    }

    it('rejects when the deployment is mid-lifecycle (not provisioned/failed) so it cannot clobber brokkr-discovery', async () => {
      const aggregate = buildRescueAggregate();
      aggregate.server.lifecycleStatus = 'PROVISIONING';
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(createMockRecord() as any);

      await expect(service.activateRescueMode(mockDeployment.id)).rejects.toThrow(BadRequestException);

      expect(mockRebootDevice).not.toHaveBeenCalled();
    });

    it('writes the server-token atom before rebooting the device', async () => {
      const aggregate = buildRescueAggregate();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as any);

      const callOrder: string[] = [];
      mockServerTokenWrite.mockImplementationOnce(async () => {
        callOrder.push('writeForDeviceBestEffort');
      });
      mockRebootDevice.mockImplementationOnce(async () => {
        callOrder.push('rebootDevice');
      });

      const jobId = await service.activateRescueMode(mockDeployment.id);

      expect(mockServerTokenWrite).toHaveBeenCalledOnce();
      expect(mockServerTokenWrite).toHaveBeenCalledWith(aggregate.server.device.id, {
        requestId: jobId,
        opLabel: 'rescue activate',
      });
      expect(mockDeviceRecordWrite).toHaveBeenCalledWith(aggregate.server.device.id, {
        requestId: jobId,
      });
      expect(mockRebootDevice).toHaveBeenCalledWith(aggregate.server.device.id, jobId, { bootDevice: 'pxe' });
      expect(callOrder).toEqual(['writeForDeviceBestEffort', 'rebootDevice']);

      expect(record.setRescueLayer).toHaveBeenCalledWith(mockRescueLiveOs.id);
      expect(record.save).toHaveBeenCalled();
    });

    it('writes the rescue ssh_pub_keys to the zone-prefixed plain Redis key', async () => {
      const aggregate = buildRescueAggregate();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as any);

      const expectedSshKeysStr = mockSshKeys.map((key) => key.key).join('\n');
      const expectedDeviceId = aggregate.server.device.id;
      const activate = vi.spyOn(rescueModeService, 'activate');

      await service.activateRescueMode(mockDeployment.id);

      expect(activate).toHaveBeenCalledWith(expect.objectContaining({ access: 'renter' }));
      expect(mockConfigAtomDelKey).not.toHaveBeenCalled();
      expect(mockResolveZoneContext).toHaveBeenCalledWith(aggregate.server.device.id);
      expect(mockConfigAtomSetString).toHaveBeenCalledWith(
        'zone-1',
        `device:${expectedDeviceId}:rescue:ssh_pub_keys`,
        expectedSshKeysStr,
        24 * 60 * 60,
      );

      expect(record.setRescueLayer).toHaveBeenCalledWith(mockRescueLiveOs.id);
      expect(record.save).toHaveBeenCalled();
    });

    it('aborts before any side effects when the rescue ssh-keys write rejects (fail-fast)', async () => {
      const aggregate = buildRescueAggregate();
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as any);
      mockConfigAtomSetString.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.activateRescueMode(mockDeployment.id)).rejects.toThrow('redis down');

      expect(mockRebootDevice).not.toHaveBeenCalled();
      expect(record.setRescueLayer).not.toHaveBeenCalled();
      expect(record.save).not.toHaveBeenCalled();
    });

    it('still reboots the device when the best-effort atom write resolves silently', async () => {
      const aggregate = buildRescueAggregate();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(createMockRecord() as any);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as any);
      mockServerTokenWrite.mockResolvedValueOnce(undefined);

      await expect(service.activateRescueMode(mockDeployment.id)).resolves.toEqual(expect.any(String));

      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });

    it('warns and still reboots when the device_record publish is skipped by the staleness race', async () => {
      const aggregate = buildRescueAggregate();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(createMockRecord() as any);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as any);
      mockDeviceRecordWrite.mockResolvedValueOnce({ written: false, reason: 'stale' });

      await expect(service.activateRescueMode(mockDeployment.id)).resolves.toEqual(expect.any(String));

      expect(mockLoggerWarn).toHaveBeenCalledWith(
        expect.stringContaining('Skipped device_record publish for rescue activate'),
        undefined,
      );
      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });

    it('logs an expected skip (no warn) when the role is not published, and still reboots', async () => {
      const aggregate = buildRescueAggregate();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(createMockRecord() as any);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as any);
      mockDeviceRecordWrite.mockResolvedValueOnce({ written: false, reason: 'role-not-published' });

      await expect(service.activateRescueMode(mockDeployment.id)).resolves.toEqual(expect.any(String));

      expect(mockLoggerWarn).not.toHaveBeenCalled();
      expect(mockLoggerLog).toHaveBeenCalledWith(expect.stringContaining('not in the publish allow-list'), undefined);
      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });
  });

  describe('deactivateRescueMode', () => {
    function buildDeactivateAggregate() {
      return {
        ...mockDeployment,
        isLocked: false,
        rescueLayer: mockRescueLiveOs,
        lifecycleActions: [],
        lifecycleJobs: [],
        server: {
          device: {
            ...mockDevice,
            ...mockDeviceMetadata,
          },
        },
        deploymentKeys: mockDeploymentKeys,
      } as any;
    }

    it('exits rescue mode even when the status is not provisioned/failed (would otherwise strand the device)', async () => {
      const aggregate = buildDeactivateAggregate();
      aggregate.server.lifecycleStatus = 'REBOOTING';
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);

      await expect(service.deactivateRescueMode(mockDeployment.id)).resolves.toEqual(expect.any(String));

      expect(record.setRescueLayer).toHaveBeenCalledWith(null);
      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });

    it('deletes the rescue ssh_pub_keys key under the device zone prefix', async () => {
      const aggregate = buildDeactivateAggregate();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);

      const jobId = await service.deactivateRescueMode(mockDeployment.id);
      expect(mockRebootDevice).toHaveBeenCalledWith(aggregate.server.device.id, jobId, { bootDevice: 'pxe' });

      expect(mockResolveZoneContext).toHaveBeenCalledWith(aggregate.server.device.id);
      expect(mockConfigAtomDelKey).toHaveBeenCalledWith(
        'zone-1',
        `device:${aggregate.server.device.id}:rescue:ssh_pub_keys`,
      );

      expect(record.setRescueLayer).toHaveBeenCalledWith(null);
      expect(record.save).toHaveBeenCalled();
    });

    it('still reboots the device when the rescue ssh-keys delete rejects (best-effort)', async () => {
      const aggregate = buildDeactivateAggregate();
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(createMockRecord() as any);
      mockConfigAtomDelKey.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.deactivateRescueMode(mockDeployment.id)).resolves.toEqual(expect.any(String));

      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });

    it('exits rescue mode for a non-default rescue layer slug', async () => {
      const aggregate = buildDeactivateAggregate();
      aggregate.rescueLayer = { ...mockRescueLiveOs, slug: 'custom-rescue', name: 'Custom Rescue' };
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);

      await expect(service.deactivateRescueMode(mockDeployment.id)).resolves.toEqual(expect.any(String));
      expect(record.setRescueLayer).toHaveBeenCalledWith(null);
      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });

    it('rejects when the deployment is not in rescue mode', async () => {
      const aggregate = buildDeactivateAggregate();
      aggregate.rescueLayer = null;
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(createMockRecord() as any);

      await expect(service.deactivateRescueMode(mockDeployment.id)).rejects.toThrow(BadRequestException);
      expect(mockRebootDevice).not.toHaveBeenCalled();
    });
  });

  describe('rescue mode during a maintenance window', () => {
    function buildAggregate(customerId: string, rescueLayer: typeof mockRescueLiveOs | null) {
      return {
        ...mockDeployment,
        customerId,
        isLocked: false,
        rescueLayer,
        lifecycleActions: [],
        lifecycleJobs: [],
        server: { device: { ...mockDevice, ...mockDeviceMetadata } },
        deploymentKeys: mockDeploymentKeys,
      } as any;
    }

    const actions: Array<[string, typeof mockRescueLiveOs | null, (svc: DeploymentsService) => Promise<string>]> = [
      ['activate', null, (svc) => svc.activateRescueMode(mockDeployment.id)],
      ['deactivate', mockRescueLiveOs, (svc) => svc.deactivateRescueMode(mockDeployment.id)],
    ];
    const windows: Array<[string, { message: string } | null, { message: string } | null, string]> = [
      ['device window', { message: 'Swapping DIMMs' }, null, 'Swapping DIMMs'],
      ['zone window', null, { message: 'Zone power work' }, 'Zone power work'],
    ];
    const orgs: Array<[string, string]> = [
      ['demand org', mockDemandOrganization.id],
      ['supply org (DC self-provision)', mockSupplyOrganization.id],
    ];
    const matrix = actions.flatMap(([action, rescueLayer, call]) =>
      windows.flatMap(([kind, deviceWindow, zoneWindow, message]) =>
        orgs.map(([org, orgId]) => ({
          action,
          rescueLayer,
          call,
          kind,
          deviceWindow,
          zoneWindow,
          message,
          org,
          orgId,
        })),
      ),
    );

    it.each(matrix)(
      '$action is refused under a $kind for a $org customer',
      async ({ rescueLayer, call, deviceWindow, zoneWindow, message, orgId }) => {
        contextOrganizationId = orgId;
        mockPrismaClient.deviceMaintenance.findFirst.mockResolvedValue(deviceWindow);
        mockPrismaClient.zoneMaintenance.findFirst.mockResolvedValue(zoneWindow);
        const aggregate = buildAggregate(orgId, rescueLayer);
        vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(aggregate);
        const record = createMockRecord();
        vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(record as any);
        const activate = vi.spyOn(rescueModeService, 'activate');
        const deactivate = vi.spyOn(rescueModeService, 'deactivate');

        const error = await call(service).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ConflictException);
        expect(error).toMatchObject({ message });
        expect(mockPrismaClient.device.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: aggregate.server.device.id } }),
        );
        expect(activate).not.toHaveBeenCalled();
        expect(deactivate).not.toHaveBeenCalled();
        expect(record.save).not.toHaveBeenCalled();
        expect(mockConfigAtomSetString).not.toHaveBeenCalled();
        expect(mockConfigAtomDelKey).not.toHaveBeenCalled();
        expect(mockRebootDevice).not.toHaveBeenCalled();
      },
    );

    it.each(actions)('%s reaches the rescue service when no window is active', async (action, rescueLayer, call) => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(
        buildAggregate(mockDemandOrganization.id, rescueLayer),
      );
      vi.spyOn(DeploymentRecord, 'findActiveById').mockResolvedValue(createMockRecord() as any);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as any);
      const reached = vi.spyOn(rescueModeService, action === 'activate' ? 'activate' : 'deactivate');

      await expect(call(service)).resolves.toEqual(expect.any(String));

      expect(reached).toHaveBeenCalledOnce();
      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });

    it.each(actions)('%s answers 404 for an unknown deployment before reading any window', async (_a, _r, call) => {
      vi.spyOn(DeploymentRecord, 'findActiveAggregateById').mockResolvedValue(null);

      await expect(call(service)).rejects.toThrow(NotFoundException);

      expect(mockPrismaClient.device.findUnique).not.toHaveBeenCalled();
      expect(mockPrismaClient.deviceMaintenance.findFirst).not.toHaveBeenCalled();
    });
  });

  describe('getInterruptibleClaims', () => {
    it('returns the real Device.id (server.deviceId), not the Server PK', async () => {
      mockPrismaClient.interruptibleClaim.findMany.mockResolvedValue([
        {
          id: 'claim-1',
          deploymentName: 'box',
          status: InterruptibleClaimStatus.Pending,
          interruptAt: new Date('2026-01-01T00:00:00.000Z'),
          serverId: 'server-pk',
          server: { deviceId: 'device-uuid' },
        },
      ]);

      const result = await service.getInterruptibleClaims(undefined, {});

      expect(mockPrismaClient.interruptibleClaim.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ include: { server: { select: { deviceId: true } } } }),
      );
      expect(result.data[0].deviceId).toBe('device-uuid');
    });
  });
});
