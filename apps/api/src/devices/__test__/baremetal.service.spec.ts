import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Test, TestingModule } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { ServerFilterOptionsSchema } from '@repo/api-client';
import {
  DeviceRole,
  DeviceSecretActorType,
  DeviceSecretKind,
  DeviceSecretPurpose,
  DeviceStatus,
  DeviceTestStatus,
  DeviceTestType,
  DeviceTokenRevocationReason,
  IpxeBuildTarget,
  type Job,
  JobStatus,
  JobType,
  RequestSource,
  ServerLifecycleStatus,
  ServerPowerStatus,
  TeeCapability,
} from '@repo/database';
import { deviceSpecColumnsFixture } from '@repo/device-domain/testing';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { TagAssignmentRepository } from '@repo/tags';
import { ContractType } from '@repo/utils';
import { CloudInitTemplatesService } from 'src/cloud-init-templates/cloud-init-templates.service';
import { ContextService } from 'src/common/context/context.service';
import { DeviceSecretService, SecretStorageUnavailableError } from 'src/device-secret/device-secret.service';
import { DeviceCoreUpdateEffects } from 'src/device-telemetry/device-core-update-effects.service';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { InventoryService } from 'src/inventory/inventory.service';
import { LifecycleService } from 'src/lifecycle/lifecycle.service';
import { OrganizationsService } from 'src/organizations/organizations.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { CloudInitProcessor } from '@repo/lifecycle/cloud-init';
import { ProvisionValidatorService } from 'src/provision/processors';
import { AgentRevokeService } from 'src/zctrl/agent-revoke/agent-revoke.service';
import { LiveOsRepublisher } from 'src/zctrl/device-record/live-os-republisher.service';
import { DhcpConfigPublisherService } from 'src/zctrl/dhcp/dhcp-config-publisher.service';
import { ZctrlCommissioningService } from 'src/zctrl/lifecycle/commissioning.service';
import { ZctrlInventoryCollectionService } from 'src/zctrl/lifecycle/inventory-collection.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BaremetalPresenter } from '../baremetal.presenter';
import { BaremetalRecord } from '../baremetal.record';
import { BaremetalService } from '../baremetal.service';
import { DeviceLifecycleEvent } from '../device-lifecycle.events';

vi.mock('@repo/layers', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/layers')>()),
  buildCustomizationCatalog: vi.fn(async () => ({ bases: [], componentsByBase: {} })),
  emptyCustomizationCatalog: () => ({ bases: [], componentsByBase: {} }),
  resolveZoneBuildId: vi.fn(async () => null),
}));

import { buildCustomizationCatalog, resolveZoneBuildId } from '@repo/layers';

vi.mock('@repo/device-domain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/device-domain')>()),
  loadDiagnosticLogStates: vi.fn(async () => new Map()),
}));

import { loadDiagnosticLogStates } from '@repo/device-domain';

describe('BaremetalService', () => {
  let service: BaremetalService;

  const ORG_ID = 'test-org-id';
  const USER_ID = 'test-user-id';

  const mockInventoryService = {
    tryTriggerListingEvent: vi.fn(),
  };

  const mockOrganizationsService = {
    getOrganization: vi.fn(),
  };

  const mockZctrlCommissioningService = {
    commissionDevice: vi.fn(),
  };
  const mockZctrlInventoryCollectionService = {
    startInventoryCollection: vi.fn(),
  };

  const mockDeviceSecretWrite = vi.fn();
  const mockDeviceSecretInvalidateAll = vi.fn();
  const mockEventEmit = vi.fn();

  const mockTx = {
    interface: {
      findMany: vi.fn(),
      updateMany: vi.fn(),
    },
    ipAddress: {
      findMany: vi.fn().mockResolvedValue([{ id: 'ip-1' }]),
      updateMany: vi.fn(),
    },
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn(),
  };

  const mockLifecycleService = {
    requestProvision: vi.fn(),
    requestPowerControl: vi.fn(),
    requestReboot: vi.fn(),
  };

  const mockCloudInitProcessor = {
    process: vi.fn(),
  };

  const mockProvisionValidator = {
    validateDiskLayouts: vi.fn(),
    validateDiskGroupHomogeneity: vi.fn(),
    validateDiskGroupSizeLimits: vi.fn(),
    validateIpxeRequirements: vi.fn(),
    validateCustomizations: vi.fn(),
  };

  const mockCloudInitTemplatesService = {
    resolveAndSave: vi.fn().mockImplementation((p: { cloudInit?: unknown }) => Promise.resolve(p.cloudInit ?? null)),
    resolveTemplateContent: vi.fn(),
    upsertFromProvision: vi.fn().mockResolvedValue(null),
  };

  const mockPrismaClient = {
    device: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      count: vi.fn(),
      update: vi.fn(),
    },
    server: {
      update: vi.fn(),
    },
    layer: {
      findUnique: vi.fn(),
    },
    $transaction: vi.fn(async (cb: (tx: typeof mockTx) => Promise<unknown>) => cb(mockTx)),
  };

  const mockLogger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
    setContext: vi.fn().mockReturnThis(),
  };

  const mockDhcpRepublishForDevice = vi.fn();
  const mockLiveOsEnqueue = vi.fn();

  const mockRevokeHydraOsLiveTokens = vi.fn().mockResolvedValue(undefined);
  const mockRevokeDeploymentTokens = vi.fn().mockResolvedValue(undefined);
  const mockAgentRevokeDevice = vi.fn().mockResolvedValue({ planId: 'plan-1' });

  const mockContextService = {
    organizationId: ORG_ID,
    userId: USER_ID,
    requestSource: RequestSource.UI,
    isOperatorAudience: false,
    requirePermission: vi.fn(),
    requireOperatorPermission: ContextService.prototype.requireOperatorPermission,
    buildAuditPayload: vi.fn().mockReturnValue({
      triggeredBy: USER_ID,
      triggeredByEmail: 'unknown',
      organizationId: ORG_ID,
    }),
  };

  const deviceCoreEffects = { applied: vi.fn() };
  const deviceDelegate = { findFirst: vi.fn(), update: vi.fn() };
  const queryRawMock = vi.fn().mockResolvedValue([]);

  beforeEach(async () => {
    queryRawMock.mockResolvedValue([]);
    ActiveRecordRegistry.configureForTest({ device: deviceDelegate, $queryRaw: queryRawMock }, () => ({
      organizationId: ORG_ID,
      system: true,
    }));

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        { provide: DeviceCoreUpdateEffects, useValue: deviceCoreEffects },
        BaremetalService,
        { provide: PrismaClient, useValue: mockPrismaClient },
        { provide: ZctrlCommissioningService, useValue: mockZctrlCommissioningService },
        { provide: ZctrlInventoryCollectionService, useValue: mockZctrlInventoryCollectionService },
        { provide: OrganizationsService, useValue: mockOrganizationsService },
        { provide: InventoryService, useValue: mockInventoryService },
        { provide: ContextService, useValue: mockContextService },
        { provide: LifecycleService, useValue: mockLifecycleService },
        { provide: CloudInitProcessor, useValue: mockCloudInitProcessor },
        { provide: ProvisionValidatorService, useValue: mockProvisionValidator },
        { provide: CloudInitTemplatesService, useValue: mockCloudInitTemplatesService },
        { provide: EventEmitter2, useValue: { emit: mockEventEmit } },
        {
          provide: DeviceSecretService,
          useValue: { write: mockDeviceSecretWrite, invalidateAll: mockDeviceSecretInvalidateAll },
        },
        { provide: DhcpConfigPublisherService, useValue: { republishForDevice: mockDhcpRepublishForDevice } },
        { provide: LiveOsRepublisher, useValue: { enqueue: mockLiveOsEnqueue } },
        {
          provide: DeviceTokensService,
          useValue: {
            revokeHydraOsLiveTokensForDevice: mockRevokeHydraOsLiveTokens,
            revokeDeploymentTokensForDevice: mockRevokeDeploymentTokens,
          },
        },
        { provide: AgentRevokeService, useValue: { revokeDevice: mockAgentRevokeDevice } },
        { provide: TagAssignmentRepository, useValue: { tagsByObject: vi.fn().mockResolvedValue(new Map()) } },
        { provide: 'LoggerServiceBaremetalService', useValue: mockLogger },
      ],
    }).compile();

    service = module.get<BaremetalService>(BaremetalService);
    mockContextService.requirePermission.mockReset();
    mockContextService.isOperatorAudience = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('getBaremetalServersPaginated', () => {
    it('loads open diagnostic logs for the page under the caller organisation and attaches them per row', async () => {
      const meta = { page: 1, pageSize: 25, totalItems: 3, totalPages: 1 };
      vi.spyOn(BaremetalRecord, 'findPaginated').mockResolvedValue({
        data: [{ id: 'device-a' }, { id: 'device-b' }, { id: 'device-c' }] as never,
        meta,
      });
      vi.mocked(loadDiagnosticLogStates).mockResolvedValue(
        new Map([
          ['device-a', { level: 'fail', reviewed: false }],
          ['device-b', { level: 'warn', reviewed: true }],
        ]),
      );
      const presentSpy = vi
        .spyOn(BaremetalPresenter, 'toResponse')
        .mockImplementation(
          (device, _extras, _catalog, diagnosticLogs) => ({ id: device.id, diagnosticLogs }) as never,
        );

      const result = await service.getBaremetalServersPaginated({ page: 1, pageSize: 25 });

      expect(loadDiagnosticLogStates).toHaveBeenCalledWith(['device-a', 'device-b', 'device-c'], ORG_ID);
      expect(presentSpy).toHaveBeenCalledTimes(3);
      expect(result).toEqual({
        data: [
          { id: 'device-a', diagnosticLogs: { level: 'fail', reviewed: false } },
          { id: 'device-b', diagnosticLogs: { level: 'warn', reviewed: true } },
          { id: 'device-c', diagnosticLogs: null },
        ],
        meta,
      });
    });
  });

  describe('listForOperator', () => {
    const page = {
      data: [{ id: 'device-a', name: 'node-a', zoneName: 'Andromeda', gpuModel: 'H100', gpuCount: 2 }],
      meta: { page: 1, pageSize: 25, totalItems: 1, totalPages: 1 },
    };

    it('refuses a caller outside the operator audience before it checks a permission or reads a row', async () => {
      const findPage = vi.spyOn(BaremetalRecord, 'findOperatorServerPage').mockResolvedValue(page);

      await expect(service.listForOperator({ page: 1 })).rejects.toThrow(
        new ForbiddenException('Operator access required'),
      );
      expect(mockContextService.requirePermission).not.toHaveBeenCalled();
      expect(findPage).not.toHaveBeenCalled();
    });

    it('refuses an operator-audience caller that does not hold admin.servers:read and reads no row', async () => {
      mockContextService.isOperatorAudience = true;
      const denied = new ForbiddenException('Missing permission admin.servers:read');
      mockContextService.requirePermission.mockImplementation(() => {
        throw denied;
      });
      const findPage = vi.spyOn(BaremetalRecord, 'findOperatorServerPage').mockResolvedValue(page);

      await expect(service.listForOperator({ page: 1 })).rejects.toBe(denied);
      expect(mockContextService.requirePermission).toHaveBeenCalledExactlyOnceWith('admin.servers', 'read');
      expect(findPage).not.toHaveBeenCalled();
    });

    it('returns the page of the record to an operator-audience caller that holds the key', async () => {
      mockContextService.isOperatorAudience = true;
      const findPage = vi.spyOn(BaremetalRecord, 'findOperatorServerPage').mockResolvedValue(page);
      const query = { page: 2, pageSize: 10, search: 'node' };

      await expect(service.listForOperator(query)).resolves.toEqual(page);
      expect(mockContextService.requirePermission).toHaveBeenCalledExactlyOnceWith('admin.servers', 'read');
      expect(findPage).toHaveBeenCalledExactlyOnceWith(query);
    });
  });

  describe('getBaremetalServerById', () => {
    it('should return presenter output when record found', async () => {
      const aggregate = { id: 'device-uuid-1', name: 'device-1' };
      const record = { data: aggregate } as unknown as BaremetalRecord;
      const presented = { id: 'device-uuid-1', formatted: true } as any;

      const findSpy = vi.spyOn(BaremetalRecord, 'findDetailByDeviceId').mockResolvedValue(record);
      const presentSpy = vi.spyOn(BaremetalPresenter, 'toResponse').mockReturnValue(presented);

      const result = await service.getBaremetalServerById('device-uuid-1');

      expect(findSpy).toHaveBeenCalledWith('device-uuid-1');
      expect(presentSpy).toHaveBeenCalledWith(aggregate, { tags: [], cables: 0 }, { bases: [], componentsByBase: {} });
      expect(result).toBe(presented);
    });

    it('should throw 404 when record is not found', async () => {
      vi.spyOn(BaremetalRecord, 'findDetailByDeviceId').mockResolvedValue(null);

      await expect(service.getBaremetalServerById('missing-uuid')).rejects.toThrow(
        new NotFoundException('Server not found'),
      );
    });

    it('fails soft to an empty catalog when hydration throws (detail read must not 500)', async () => {
      const aggregate = { id: 'device-uuid-1', name: 'device-1' };
      const record = { data: aggregate } as unknown as BaremetalRecord;
      vi.spyOn(BaremetalRecord, 'findDetailByDeviceId').mockResolvedValue(record);
      const presentSpy = vi.spyOn(BaremetalPresenter, 'toResponse').mockReturnValue({ ok: true } as any);
      vi.mocked(buildCustomizationCatalog).mockRejectedValueOnce(new Error('layer table unavailable'));

      const result = await service.getBaremetalServerById('device-uuid-1');

      expect(result).toEqual({ ok: true });
      expect(presentSpy).toHaveBeenCalledWith(aggregate, { tags: [], cables: 0 }, { bases: [], componentsByBase: {} });
      expect(mockLogger.error).toHaveBeenCalled();
    });

    it('propagates ConflictException from resolveZoneBuildId (business error, not fail-soft)', async () => {
      const aggregate = { id: 'device-uuid-1', name: 'device-1' };
      const record = { data: aggregate } as unknown as BaremetalRecord;
      vi.spyOn(BaremetalRecord, 'findDetailByDeviceId').mockResolvedValue(record);
      vi.mocked(resolveZoneBuildId).mockRejectedValueOnce(new ConflictException('no ready build'));

      await expect(service.getBaremetalServerById('device-uuid-1')).rejects.toThrow(ConflictException);
    });
  });

  describe('commissionDiscoveredServer', () => {
    const commissionDTO = {
      id: 'device-uuid-123',
      macAddress: 'AA:BB:CC:DD:EE:FF',
      ipmiLogin: 'admin',
      ipmiPassword: 'secret',
    } as const;

    beforeEach(() => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
    });

    it('should look up the device, create the job, and enqueue via the zone controller commissioning service', async () => {
      vi.spyOn(BaremetalRecord, 'createCommissionJob').mockResolvedValue({} as any);
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
        data: { id: 'device-uuid-123', zoneId: 'zone-uuid' },
      } as unknown as BaremetalRecord);
      mockZctrlCommissioningService.commissionDevice.mockResolvedValue({ success: true });

      await service.commissionDiscoveredServer(commissionDTO);

      expect(mockContextService.requirePermission).toHaveBeenCalledWith('device', 'create');
      expect(BaremetalRecord.findByDeviceIdOrThrow).toHaveBeenCalledWith('device-uuid-123');
      expect(mockDeviceSecretWrite).toHaveBeenCalledWith(
        'device-uuid-123',
        DeviceSecretPurpose.BMC,
        DeviceSecretKind.USER,
        { user: 'admin', pass: 'secret' },
        USER_ID,
        { skipIfLivePresent: true },
      );
      expect(BaremetalRecord.createCommissionJob).toHaveBeenCalledWith(commissionDTO, expect.any(String));
      expect(mockZctrlCommissioningService.commissionDevice).toHaveBeenCalledWith(
        'device-uuid-123',
        expect.any(String),
        {},
        'zone-uuid',
      );
    });

    it('blocks (fail closed) and never creates a job when the zone is not enrolled for secret storage', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
        data: { id: 'device-uuid-123', zoneId: 'zone-uuid' },
      } as unknown as BaremetalRecord);
      const createJobSpy = vi.spyOn(BaremetalRecord, 'createCommissionJob').mockResolvedValue({} as any);
      mockDeviceSecretWrite.mockRejectedValue(new SecretStorageUnavailableError('zone zone-uuid is not enrolled'));

      await expect(service.commissionDiscoveredServer(commissionDTO)).rejects.toThrow(BadRequestException);
      expect(createJobSpy).not.toHaveBeenCalled();
      expect(mockZctrlCommissioningService.commissionDevice).not.toHaveBeenCalled();
    });

    it('should reject when the caller lacks an admin-level role', async () => {
      mockContextService.requirePermission.mockImplementation(() => {
        throw new ForbiddenException();
      });
      const createJobSpy = vi.spyOn(BaremetalRecord, 'createCommissionJob').mockResolvedValue({} as any);

      await expect(service.commissionDiscoveredServer(commissionDTO)).rejects.toThrow(ForbiddenException);
      expect(createJobSpy).not.toHaveBeenCalled();
      expect(mockZctrlCommissioningService.commissionDevice).not.toHaveBeenCalled();
    });

    it('should 404 and not create a job for a foreign-supplier device', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockRejectedValue(new NotFoundException('Device not found'));
      const createJobSpy = vi.spyOn(BaremetalRecord, 'createCommissionJob').mockResolvedValue({} as any);

      await expect(service.commissionDiscoveredServer(commissionDTO)).rejects.toThrow(NotFoundException);
      expect(createJobSpy).not.toHaveBeenCalled();
      expect(mockZctrlCommissioningService.commissionDevice).not.toHaveBeenCalled();
    });

    it('should throw BadRequestException and not create a job when the device has no zone', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
        data: { id: 'device-uuid-123', zoneId: null },
      } as unknown as BaremetalRecord);
      const createJobSpy = vi.spyOn(BaremetalRecord, 'createCommissionJob').mockResolvedValue({} as any);

      await expect(service.commissionDiscoveredServer(commissionDTO)).rejects.toThrow(BadRequestException);
      expect(createJobSpy).not.toHaveBeenCalled();
      expect(mockZctrlCommissioningService.commissionDevice).not.toHaveBeenCalled();
    });
  });

  describe('collectInventory', () => {
    it('rejects a caller without device:update before any collection work', async () => {
      mockContextService.requirePermission.mockImplementation(() => {
        throw new ForbiddenException();
      });
      const findSpy = vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow');

      await expect(service.collectInventory('device-uuid-1')).rejects.toThrow(ForbiddenException);

      expect(mockContextService.requirePermission).toHaveBeenCalledWith('device', 'update');
      expect(findSpy).not.toHaveBeenCalled();
      expect(mockZctrlInventoryCollectionService.startInventoryCollection).not.toHaveBeenCalled();
    });

    it('throws NotFoundException and never enqueues when the device does not exist', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockRejectedValue(new NotFoundException('Device not found'));

      await expect(service.collectInventory('missing-uuid')).rejects.toThrow(NotFoundException);

      expect(mockZctrlInventoryCollectionService.startInventoryCollection).not.toHaveBeenCalled();
    });

    it('throws BadRequestException and never enqueues when the device has no zone', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
        data: { id: 'device-uuid-1', zoneId: null },
      } as unknown as BaremetalRecord);

      await expect(service.collectInventory('device-uuid-1')).rejects.toThrow(BadRequestException);

      expect(mockZctrlInventoryCollectionService.startInventoryCollection).not.toHaveBeenCalled();
    });

    it('enqueues inventory_collection on the device zone and returns the job id', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
        data: { id: 'device-uuid-1', zoneId: 'zone-uuid' },
      } as unknown as BaremetalRecord);
      mockZctrlInventoryCollectionService.startInventoryCollection.mockResolvedValue({
        jobId: 'inventory-cron-device-uuid-1',
      });

      const result = await service.collectInventory('device-uuid-1');

      expect(mockContextService.requirePermission).toHaveBeenCalledWith('device', 'update');
      expect(mockZctrlInventoryCollectionService.startInventoryCollection).toHaveBeenCalledWith(
        'device-uuid-1',
        'zone-uuid',
      );
      expect(result).toEqual({ jobId: 'inventory-cron-device-uuid-1' });
    });
  });

  describe('powerServer', () => {
    const inventoryServer = (
      server: Partial<{
        lifecycleStatus: ServerLifecycleStatus;
        powerStatus: ServerPowerStatus | null;
        deployments: { id: string; endDate: Date | null; isLocked: boolean }[];
      }> = {},
    ) =>
      ({
        data: {
          id: 'device-uuid-1',
          zoneId: 'zone-uuid',
          server: {
            lifecycleStatus: ServerLifecycleStatus.INVENTORY,
            powerStatus: ServerPowerStatus.On,
            deployments: [],
            ...server,
          },
        },
      }) as unknown as BaremetalRecord;
    const lifecycleJob = { data: { id: '9b2f1c3e-4d5a-4b6c-8d7e-0f1a2b3c4d5e' } };

    beforeEach(() => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      mockLifecycleService.requestPowerControl.mockResolvedValue(lifecycleJob);
      mockLifecycleService.requestReboot.mockResolvedValue(lifecycleJob);
    });

    it('rejects a caller without device:power-control before any lookup', async () => {
      mockContextService.requirePermission.mockImplementation(() => {
        throw new ForbiddenException();
      });
      const findSpy = vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow');

      await expect(service.powerServer('device-uuid-1', 'cycle')).rejects.toThrow(ForbiddenException);

      expect(mockContextService.requirePermission).toHaveBeenCalledWith('device', 'power-control');
      expect(findSpy).not.toHaveBeenCalled();
      expect(mockLifecycleService.requestReboot).not.toHaveBeenCalled();
    });

    it('throws BadRequestException and never enqueues when the device has no zone', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
        data: { id: 'device-uuid-1', zoneId: null },
      } as unknown as BaremetalRecord);

      await expect(service.powerServer('device-uuid-1', 'on')).rejects.toThrow(BadRequestException);

      expect(mockLifecycleService.requestPowerControl).not.toHaveBeenCalled();
    });

    it('refuses a server that is not in inventory and never enqueues', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(
        inventoryServer({ lifecycleStatus: ServerLifecycleStatus.PROVISIONED }),
      );

      await expect(service.powerServer('device-uuid-1', 'off')).rejects.toThrow(BadRequestException);

      expect(mockLifecycleService.requestPowerControl).not.toHaveBeenCalled();
    });

    it.each([
      { lock: 'queued', isLocked: false, lifecycleStatus: ServerLifecycleStatus.INVENTORY },
      { lock: 'locked', isLocked: true, lifecycleStatus: ServerLifecycleStatus.INVENTORY },
      { lock: 'locked', isLocked: true, lifecycleStatus: ServerLifecycleStatus.PROVISIONED },
    ])(
      'refuses a $lifecycleStatus server with an active $lock deployment, names it and never enqueues',
      async ({ isLocked, lifecycleStatus }) => {
        vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(
          inventoryServer({ lifecycleStatus, deployments: [{ id: 'deployment-uuid-1', endDate: null, isLocked }] }),
        );

        const attempt = service.powerServer('device-uuid-1', 'off');

        await expect(attempt).rejects.toThrow(BadRequestException);
        await expect(attempt).rejects.toThrow(/deployment deployment-uuid-1/);
        expect(mockLifecycleService.requestPowerControl).not.toHaveBeenCalled();
      },
    );

    it('accepts an inventory server whose only deployment has ended', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(
        inventoryServer({ deployments: [{ id: 'deployment-uuid-1', endDate: new Date(), isLocked: true }] }),
      );

      await service.powerServer('device-uuid-1', 'off');

      expect(mockLifecycleService.requestPowerControl).toHaveBeenCalled();
    });

    it('refuses a server mid power transition and never enqueues', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(
        inventoryServer({ powerStatus: ServerPowerStatus.PoweringOn }),
      );

      await expect(service.powerServer('device-uuid-1', 'cycle')).rejects.toThrow(BadRequestException);

      expect(mockLifecycleService.requestReboot).not.toHaveBeenCalled();
    });

    it.each(['on', 'off'] as const)(
      'enqueues the %s power saga for the device and returns the job id',
      async (action) => {
        vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(inventoryServer());

        const result = await service.powerServer('device-uuid-1', action);

        expect(mockLifecycleService.requestPowerControl).toHaveBeenCalledWith({
          operation: action,
          deviceId: 'device-uuid-1',
          userId: USER_ID,
          organizationId: ORG_ID,
          source: RequestSource.UI,
        });
        expect(mockLifecycleService.requestPowerControl.mock.lastCall).toHaveLength(1);
        expect(result).toEqual({ jobId: lifecycleJob.data.id });
      },
    );

    it('enqueues the reboot saga for a cycle on a server with an unknown power state', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(inventoryServer({ powerStatus: null }));

      const result = await service.powerServer('device-uuid-1', 'cycle');

      expect(mockLifecycleService.requestReboot).toHaveBeenCalledWith({
        deviceId: 'device-uuid-1',
        userId: USER_ID,
        organizationId: ORG_ID,
        source: RequestSource.UI,
      });
      expect(mockLifecycleService.requestReboot.mock.lastCall).toHaveLength(1);
      expect(mockLifecycleService.requestPowerControl).not.toHaveBeenCalled();
      expect(result).toEqual({ jobId: lifecycleJob.data.id });
    });

    it('logs the audited actor for the power request', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(inventoryServer());

      await service.powerServer('device-uuid-1', 'off');

      expect(mockContextService.buildAuditPayload).toHaveBeenCalled();
      expect(mockLogger.log).toHaveBeenCalledWith(expect.stringContaining(`actor=unknown (${USER_ID})`));
    });
  });

  describe('updateListing', () => {
    it('record policy rejects a caller without device:update', () => {
      ActiveRecordRegistry.configureForTest({}, () => ({
        organizationId: ORG_ID,
        permissions: new Set<string>(),
      }));
      try {
        expect(() => BaremetalRecord.requireAction('updateListing')).toThrow(ForbiddenException);
        expect(() => BaremetalRecord.requireAction('updateNickname')).toThrow(ForbiddenException);
        expect(() => BaremetalRecord.requireAction('decommission')).toThrow(ForbiddenException);
      } finally {
        ActiveRecordRegistry.configureForTest({}, null);
      }
    });

    it('service.updateListing rejects a caller without device:update before saving', async () => {
      ActiveRecordRegistry.configureForTest({}, () => ({
        organizationId: ORG_ID,
        permissions: new Set<string>(),
      }));
      try {
        const record = BaremetalRecord.build({ id: 'device-uuid-1' });
        const saveSpy = vi.spyOn(record, 'save').mockResolvedValue(undefined);
        vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record);

        await expect(service.updateListing('device-uuid-1', { hourlyPrice: 1, isListed: true } as any)).rejects.toThrow(
          ForbiddenException,
        );

        expect(saveSpy).not.toHaveBeenCalled();
        expect(mockInventoryService.tryTriggerListingEvent).not.toHaveBeenCalled();
      } finally {
        ActiveRecordRegistry.configureForTest({}, null);
      }
    });
  });

  describe('updateServerInfo', () => {
    it('writes the server live OS and republishes the device', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
        data: { id: 'device-uuid-1' },
        applyCoreUpdate: vi.fn(),
      } as never);
      mockPrismaClient.layer.findUnique.mockResolvedValue({ id: 'layer-light' });
      mockPrismaClient.server.update.mockResolvedValue({});

      await service.updateServerInfo('device-uuid-1', { liveOs: 'brokkr-live-light' });

      expect(mockPrismaClient.server.update).toHaveBeenCalledWith({
        where: { deviceId: 'device-uuid-1' },
        data: { liveLayerId: 'layer-light' },
      });
      expect(mockLiveOsEnqueue).toHaveBeenCalledWith({ level: 'device', deviceId: 'device-uuid-1' });
    });

    it('clears the server live OS to the zone default and republishes the device', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
        data: { id: 'device-uuid-1' },
        applyCoreUpdate: vi.fn(),
      } as never);
      mockPrismaClient.server.update.mockResolvedValue({});

      await service.updateServerInfo('device-uuid-1', { liveOs: null });

      expect(mockPrismaClient.layer.findUnique).not.toHaveBeenCalled();
      expect(mockPrismaClient.server.update).toHaveBeenCalledWith({
        where: { deviceId: 'device-uuid-1' },
        data: { liveLayerId: null },
      });
      expect(mockLiveOsEnqueue).toHaveBeenCalledWith({ level: 'device', deviceId: 'device-uuid-1' });
    });

    it('rejects an uncataloged live OS before writing the nickname or eco mode', async () => {
      const record = BaremetalRecord.build({ id: 'device-uuid-1' });
      const saveSpy = vi.spyOn(record, 'save').mockResolvedValue(undefined);
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record);
      mockPrismaClient.layer.findUnique.mockResolvedValue(null);

      await expect(
        service.updateServerInfo('device-uuid-1', {
          nickname: 'renamed',
          ecoMode: true,
          liveOs: 'brokkr-live-light',
        }),
      ).rejects.toThrow(BadRequestException);

      expect(saveSpy).not.toHaveBeenCalled();
      expect(mockPrismaClient.server.update).not.toHaveBeenCalled();
      expect(mockPrismaClient.device.update).not.toHaveBeenCalled();
      expect(mockLiveOsEnqueue).not.toHaveBeenCalled();
    });

    it('rejects a caller without device:update before touching the device', async () => {
      mockContextService.requirePermission.mockImplementation((_r: string, a: string) => {
        if (a === 'update') throw new ForbiddenException();
      });
      const findSpy = vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow');

      await expect(service.updateServerInfo('device-uuid-1', { nickname: 'x' } as never)).rejects.toThrow(
        ForbiddenException,
      );

      expect(mockContextService.requirePermission).toHaveBeenCalledWith('device', 'update');
      expect(findSpy).not.toHaveBeenCalled();
    });

    it('maps a provided ipxeBuildTarget to the Prisma enum via server.update', async () => {
      const record = { data: { id: 'device-uuid-1' }, applyCoreUpdate: vi.fn() };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockPrismaClient.server.update.mockResolvedValue({});

      await service.updateServerInfo('device-uuid-1', { ipxeBuildTarget: 'SNP' });

      expect(mockPrismaClient.server.update).toHaveBeenCalledWith({
        where: { deviceId: 'device-uuid-1' },
        data: { ipxeBuildTarget: IpxeBuildTarget.SNP },
      });
      // ipxeBuildTarget feeds the per-device DHCP reservation atom — updateServerInfo must eagerly
      // republish so the zone controller serves the new bootfile without waiting for the reconcile cron.
      expect(mockDhcpRepublishForDevice).toHaveBeenCalledWith('device-uuid-1');
    });

    it('clears ipxeBuildTarget (null) via server.update', async () => {
      const record = { data: { id: 'device-uuid-1' }, applyCoreUpdate: vi.fn() };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockPrismaClient.server.update.mockResolvedValue({});

      await service.updateServerInfo('device-uuid-1', { ipxeBuildTarget: null });

      expect(mockPrismaClient.server.update).toHaveBeenCalledWith({
        where: { deviceId: 'device-uuid-1' },
        data: { ipxeBuildTarget: null },
      });
      expect(mockDhcpRepublishForDevice).toHaveBeenCalledWith('device-uuid-1');
    });

    it('does not touch ipxeBuildTarget or republish DHCP on a nickname-only change (field absent)', async () => {
      const change = { deviceId: 'device-uuid-1', fields: [], displayFields: ['nickname'], previousZoneId: null };
      const record = {
        data: { id: 'device-uuid-1' },
        applyCoreUpdate: vi.fn().mockResolvedValue(change),
        isDirty: true,
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockPrismaClient.server.update.mockResolvedValue({});

      await service.updateServerInfo('device-uuid-1', { nickname: 'renamed' });

      expect(deviceCoreEffects.applied).toHaveBeenCalledExactlyOnceWith(change);

      expect(record.applyCoreUpdate).toHaveBeenCalledWith({ nickname: 'renamed' }, mockTx);
      expect(record.save).toHaveBeenCalledWith({ tx: mockTx });
      // ipxeBuildTarget undefined (not null) → no per-device DHCP atom change → no eager republish,
      // and server.update must not spuriously write the field.
      expect(mockDhcpRepublishForDevice).not.toHaveBeenCalled();
      for (const call of mockPrismaClient.server.update.mock.calls) {
        expect(call[0].data).not.toHaveProperty('ipxeBuildTarget');
      }
    });

    it('propagates a server.update failure and does not republish DHCP', async () => {
      const record = { data: { id: 'device-uuid-1' }, applyCoreUpdate: vi.fn() };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockPrismaClient.server.update.mockRejectedValueOnce(new Error('db write failed'));

      await expect(service.updateServerInfo('device-uuid-1', { ipxeBuildTarget: 'SNP' })).rejects.toThrow(
        'db write failed',
      );
      // The persist failed, so the eager republish (which runs only after Promise.all resolves)
      // must not fire — the zone controller is never told about a bootfile change that didn't commit.
      expect(mockDhcpRepublishForDevice).not.toHaveBeenCalled();
      expect(deviceCoreEffects.applied).not.toHaveBeenCalled();
    });
  });

  describe('updateNickname', () => {
    it('should throw NotFoundException when device not found', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockRejectedValue(new NotFoundException('Device not found'));

      await expect(service.updateNickname('nonexistent-uuid', 'new-name')).rejects.toThrow(NotFoundException);
    });

    it('should update nickname, save, and return presenter output', async () => {
      const record = {
        data: { id: 'device-uuid-1' },
        updateNickname: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      const aggregate = { id: 'device-uuid-1' } as any;
      const presented = { id: 'device-uuid-1', formatted: true } as any;

      const recordWithData = { ...record, data: aggregate };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(
        recordWithData as unknown as BaremetalRecord,
      );
      vi.spyOn(BaremetalPresenter, 'toResponse').mockReturnValue(presented);

      const result = await service.updateNickname('device-uuid-1', 'new-name');

      expect(BaremetalRecord.findByDeviceIdOrThrow).toHaveBeenCalledWith('device-uuid-1');
      expect(record.updateNickname).toHaveBeenCalledWith('new-name');
      expect(record.save).toHaveBeenCalled();
      expect(result).toBe(presented);
    });
  });

  describe('isHealthy on single-device reads', () => {
    const deviceRow = {
      ...deviceSpecColumnsFixture,
      id: 'device-uuid-1',
      status: DeviceStatus.ACTIVE,
      description: null,
      primaryIp4: null,
      primaryIp6: null,
      oobIp: null,
      zone: null,
      deviceModel: null,
      rackAssignment: null,
      _count: {
        interfaces: 0,
        consolePorts: 0,
        consoleServerPorts: 0,
        powerPorts: 0,
        powerOutlets: 0,
        frontPorts: 0,
        rearPorts: 0,
      },
      server: {
        id: 'server-1',
        lifecycleStatus: ServerLifecycleStatus.INVENTORY,
        updatedAt: new Date('2024-01-01T00:00:00.000Z'),
        powerStatus: null,
        ipxeBuildTarget: null,
        liveLayer: null,
        ipxeBuildVersion: null,
        purgeTtys: null,
        storageLayouts: {},
        netplanOverride: null,
        vpcCapable: null,
        teeEnabled: false,
        teeCapable: TeeCapability.FALSE,
        ecoMode: false,
        hourlyPrice: '2.00',
        floorHourlyPrice: '1.00',
        isListed: false,
        isInterruptible: false,
        deployments: [],
        serversInReservationInvite: [],
      },
      supplierId: 'supplier-1',
      supplier: { id: 'supplier-1', name: 'Supplier' },
      interfaces: [],
      cpus: [],
      gpus: [],
      storageDrives: [],
      memoryConfig: null,
    };

    const burnInRun = (testPassed: boolean) => ({
      id: `run-${testPassed}`,
      deviceId: 'device-uuid-1',
      type: DeviceTestType.GpuBurnIn,
      status: DeviceTestStatus.Completed,
      testPassed,
      endTime: new Date('2024-02-01T00:00:00.000Z'),
    });

    const latestRuns = (runs: unknown[]) =>
      queryRawMock.mockImplementation(async (sql: TemplateStringsArray) =>
        sql.join('').includes('"DeviceTestRun"') ? runs : [],
      );

    beforeEach(() => {
      deviceDelegate.findFirst.mockResolvedValue(deviceRow);
    });

    it('detail read reports a failed latest burn-in as unhealthy', async () => {
      latestRuns([burnInRun(false)]);

      const result = await service.getBaremetalServerById('device-uuid-1');

      expect(result.isHealthy).toBe(false);
    });

    it('detail read reports a passed latest burn-in as healthy', async () => {
      latestRuns([burnInRun(true)]);

      const result = await service.getBaremetalServerById('device-uuid-1');

      expect(result.isHealthy).toBe(true);
    });

    it('detail read reports unknown health as null when no completed run exists', async () => {
      latestRuns([]);

      const result = await service.getBaremetalServerById('device-uuid-1');

      expect(result.isHealthy).toBeNull();
    });

    it('updateListing re-hydrates the failed run that save() drops from the reloaded row', async () => {
      latestRuns([burnInRun(false)]);
      deviceDelegate.update.mockResolvedValue({ ...deviceRow, server: { ...deviceRow.server, isListed: true } });

      const result = await service.updateListing('device-uuid-1', {
        hourlyPrice: 2,
        isListed: true,
        billingFrequency: 'Weekly',
      });

      expect(deviceDelegate.update).toHaveBeenCalled();
      expect(result.isHealthy).toBe(false);
    });

    it('updateNickname re-hydrates the failed run that save() drops from the reloaded row', async () => {
      latestRuns([burnInRun(false)]);
      deviceDelegate.update.mockResolvedValue({ ...deviceRow, nickname: 'new-name' });

      const result = await service.updateNickname('device-uuid-1', 'new-name');

      expect(result.dcim.nickname).toBe('new-name');
      expect(result.isHealthy).toBe(false);
    });
  });

  const decommissionJobFixture: Job = {
    id: 'job-1',
    job: {},
    jobType: JobType.Decommission,
    deviceId: 'device-uuid-1',
    status: JobStatus.Completed,
    lastCompletedStep: null,
    error: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  describe('updateServerToDecommissioned', () => {
    it('should call requireAction("decommission") as a fail-fast permission gate', async () => {
      const requireActionSpy = vi.spyOn(BaremetalRecord, 'requireAction').mockImplementation(() => {
        throw new ForbiddenException();
      });

      await expect(service.updateServerToDecommissioned('device-uuid-1')).rejects.toThrow(ForbiddenException);
      expect(requireActionSpy).toHaveBeenCalledWith('decommission');
    });

    it('should throw NotFoundException when device not found', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockRejectedValue(new NotFoundException('Server not found'));

      await expect(service.updateServerToDecommissioned('device-uuid-1')).rejects.toThrow(NotFoundException);
    });

    it('should throw BadRequestException when device has an active deployment', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue({
        data: {
          id: 'device-uuid-1',
          server: { deployments: [{ id: 'deploy-1', endDate: null }] },
        },
      } as unknown as BaremetalRecord);

      await expect(service.updateServerToDecommissioned('device-uuid-1')).rejects.toThrow(BadRequestException);
    });

    it('should throw BadRequestException when device has an active reservation invite', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const record = {
        data: {
          id: 'device-uuid-1',
          server: {
            deployments: [],
            serversInReservationInvite: [
              {
                reservationInvite: {
                  dateAccepted: null,
                  dateDeleted: null,
                  dateExpires: new Date(Date.now() + 86_400_000),
                },
              },
            ],
          },
        },
        decommission: vi.fn(),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);

      await expect(service.updateServerToDecommissioned('device-uuid-1')).rejects.toThrow(
        'Cannot decommission device with an active reservation invite',
      );
      expect(record.decommission).not.toHaveBeenCalled();
    });

    it('re-checks the guards on the in-transaction read so an invite created meanwhile still blocks', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const invitedRead = {
        data: {
          id: 'device-uuid-1',
          server: {
            deployments: [],
            serversInReservationInvite: [
              {
                reservationInvite: {
                  dateAccepted: null,
                  dateDeleted: null,
                  dateExpires: new Date(Date.now() + 86_400_000),
                },
              },
            ],
          },
        },
        decommission: vi.fn(),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow')
        .mockResolvedValueOnce({
          data: { id: 'device-uuid-1', server: { deployments: [] } },
        } as unknown as BaremetalRecord)
        .mockResolvedValueOnce(invitedRead as unknown as BaremetalRecord);

      await expect(service.updateServerToDecommissioned('device-uuid-1')).rejects.toThrow(
        'Cannot decommission device with an active reservation invite',
      );
      expect(invitedRead.decommission).not.toHaveBeenCalled();
    });

    it('soft-deletes interfaces + their IPs, invalidates secrets, and emits SoftDeleted (no active deployment)', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const record = {
        data: { id: 'device-uuid-1', server: { deployments: [] } },
        decommission: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue(decommissionJobFixture);
      mockTx.interface.findMany.mockResolvedValue([{ id: 'iface-1' }, { id: 'iface-2' }]);
      mockTx.ipAddress.updateMany.mockResolvedValue({ count: 2 });
      mockTx.interface.updateMany.mockResolvedValue({ count: 2 });

      const result = await service.updateServerToDecommissioned('device-uuid-1');

      expect(record.decommission).toHaveBeenCalled();
      expect(record.save).toHaveBeenCalledWith({ tx: mockTx });

      expect(mockTx.ipAddress.updateMany).toHaveBeenCalledWith({
        where: { interfaceId: { in: ['iface-1', 'iface-2'] }, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(mockTx.interface.updateMany).toHaveBeenCalledWith({
        where: { deviceId: 'device-uuid-1', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(mockDeviceSecretInvalidateAll).toHaveBeenCalledWith(
        'device-uuid-1',
        { type: DeviceSecretActorType.USER, id: USER_ID },
        'DEVICE_DECOMMISSIONED',
        mockTx,
      );
      expect(mockEventEmit).toHaveBeenCalledWith(DeviceLifecycleEvent.SoftDeleted, { deviceId: 'device-uuid-1' });
      expect(result).toEqual({ success: true });
    });

    it('decommissioning a server soft-deletes its cables after the device save, in the same transaction, freeing its switch port', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const record = {
        data: { id: 'device-uuid-1', server: { deployments: [] } },
        decommission: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue(decommissionJobFixture);
      mockTx.interface.findMany.mockResolvedValue([]);
      mockTx.interface.updateMany.mockResolvedValue({ count: 0 });

      await service.updateServerToDecommissioned('device-uuid-1');

      const [[sql, ports]] = mockTx.$executeRaw.mock.calls;
      expect(sql.join('')).toContain('UPDATE "Cable"');
      expect(ports.values).toContainEqual(['device-uuid-1']);
      expect(mockTx.$executeRaw.mock.invocationCallOrder[0]).toBeGreaterThan(record.save.mock.invocationCallOrder[0]);
    });

    it('revokes BROKKR_LIVE and DEPLOYMENT_OS tokens after the decommission commits', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const record = {
        data: { id: 'device-uuid-1', server: { deployments: [] } },
        decommission: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue(decommissionJobFixture);
      mockTx.interface.findMany.mockResolvedValue([]);
      mockTx.interface.updateMany.mockResolvedValue({ count: 0 });

      await service.updateServerToDecommissioned('device-uuid-1');

      expect(mockRevokeHydraOsLiveTokens).toHaveBeenCalledWith(
        'device-uuid-1',
        DeviceTokenRevocationReason.MANUAL,
        expect.stringContaining('device-uuid-1'),
      );
      expect(mockRevokeDeploymentTokens).toHaveBeenCalledWith(
        'device-uuid-1',
        DeviceTokenRevocationReason.MANUAL,
        expect.stringContaining('device-uuid-1'),
      );
    });

    it('still revokes DEPLOYMENT_OS tokens and succeeds when the BROKKR_LIVE revoke throws', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const record = {
        data: { id: 'device-uuid-1', server: { deployments: [] } },
        decommission: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue(decommissionJobFixture);
      mockTx.interface.findMany.mockResolvedValue([]);
      mockTx.interface.updateMany.mockResolvedValue({ count: 0 });
      mockRevokeHydraOsLiveTokens.mockRejectedValueOnce(new Error('Hydra OS Live revoke failed'));

      const result = await service.updateServerToDecommissioned('device-uuid-1');

      expect(mockRevokeHydraOsLiveTokens).toHaveBeenCalledOnce();
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('BROKKR_LIVE'), expect.any(String));
      expect(mockRevokeDeploymentTokens).toHaveBeenCalledWith(
        'device-uuid-1',
        DeviceTokenRevocationReason.MANUAL,
        expect.stringContaining('device-uuid-1'),
      );
      expect(result).toEqual({ success: true });
    });

    it('still succeeds when the DEPLOYMENT_OS revoke throws after BROKKR_LIVE has already run', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const record = {
        data: { id: 'device-uuid-1', server: { deployments: [] } },
        decommission: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue(decommissionJobFixture);
      mockTx.interface.findMany.mockResolvedValue([]);
      mockTx.interface.updateMany.mockResolvedValue({ count: 0 });
      mockRevokeDeploymentTokens.mockRejectedValueOnce(new Error('deployment-os revoke failed'));

      const result = await service.updateServerToDecommissioned('device-uuid-1');

      expect(mockRevokeHydraOsLiveTokens).toHaveBeenCalledWith(
        'device-uuid-1',
        DeviceTokenRevocationReason.MANUAL,
        expect.stringContaining('device-uuid-1'),
      );
      expect(mockRevokeDeploymentTokens).toHaveBeenCalledOnce();
      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('DEPLOYMENT_OS'), expect.any(String));
      expect(result).toEqual({ success: true });
    });

    it('decommission calls AgentRevokeService.revokeDevice with reason decommissioned', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const record = {
        data: { id: 'device-uuid-1', zoneId: 'zone-uuid-1', server: { deployments: [] } },
        decommission: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue(decommissionJobFixture);
      mockTx.interface.findMany.mockResolvedValue([]);
      mockTx.interface.updateMany.mockResolvedValue({ count: 0 });

      await service.updateServerToDecommissioned('device-uuid-1');

      expect(mockAgentRevokeDevice).toHaveBeenCalledExactlyOnceWith({
        zoneId: 'zone-uuid-1',
        deviceId: 'device-uuid-1',
        reason: 'decommissioned',
      });
    });

    it('a revoke error does not fail the decommission', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const record = {
        data: { id: 'device-uuid-1', zoneId: 'zone-uuid-1', server: { deployments: [] } },
        decommission: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue(decommissionJobFixture);
      mockTx.interface.findMany.mockResolvedValue([]);
      mockTx.interface.updateMany.mockResolvedValue({ count: 0 });
      mockAgentRevokeDevice.mockRejectedValueOnce(new Error('zone not enrolled'));

      const result = await service.updateServerToDecommissioned('device-uuid-1');

      expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('agent token revoke'), expect.any(String));
      expect(mockRevokeHydraOsLiveTokens).toHaveBeenCalledOnce();
      expect(result).toEqual({ success: true });
    });

    it('skips the IP soft-delete when the device has no live interfaces', async () => {
      mockContextService.requirePermission.mockImplementation(() => undefined);
      const record = {
        data: { id: 'device-uuid-1', server: { deployments: [] } },
        decommission: vi.fn(),
        save: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue(decommissionJobFixture);
      mockTx.interface.findMany.mockResolvedValue([]);
      mockTx.interface.updateMany.mockResolvedValue({ count: 0 });

      await service.updateServerToDecommissioned('device-uuid-1');

      expect(mockTx.ipAddress.updateMany).not.toHaveBeenCalled();
      expect(mockTx.interface.updateMany).toHaveBeenCalledWith({
        where: { deviceId: 'device-uuid-1', deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
    });
  });

  describe('getServerFilterOptions', () => {
    const ORG_ID = 'org-1';

    it('requires device:read and reads nothing when it is denied', async () => {
      mockContextService.requirePermission.mockImplementation(() => {
        throw new ForbiddenException();
      });
      const raw = vi.spyOn(BaremetalRecord, 'getServerFilterOptionsRaw');

      await expect(service.getServerFilterOptions(ORG_ID)).rejects.toThrow(ForbiddenException);

      expect(mockContextService.requirePermission).toHaveBeenCalledExactlyOnceWith('device', 'read');
      expect(mockOrganizationsService.getOrganization).not.toHaveBeenCalled();
      expect(raw).not.toHaveBeenCalled();
    });

    it('throws when organization is missing', async () => {
      mockOrganizationsService.getOrganization.mockResolvedValue(null);

      await expect(service.getServerFilterOptions(ORG_ID)).rejects.toThrow(NotFoundException);
    });

    it('builds All-prefixed deviceStatuses, derived statuses, and a schema-valid payload', async () => {
      mockOrganizationsService.getOrganization.mockResolvedValue({ id: ORG_ID });
      vi.spyOn(BaremetalRecord, 'getServerFilterOptionsRaw').mockResolvedValue({
        gpuCounts: [8, 2],
        gpuModels: ['H100', 'A100'],
        memorySizes: [2048, 1024],
        statusTuples: [
          { rawStatus: 'inventory', deviceRole: DeviceRole.Server, hasActiveDeployment: false },
          { rawStatus: 'inventory', deviceRole: DeviceRole.Server, hasActiveDeployment: true },
          { rawStatus: 'provisioned', deviceRole: DeviceRole.Server, hasActiveDeployment: false },
        ],
      });

      const result = await service.getServerFilterOptions(ORG_ID);

      expect(BaremetalRecord.getServerFilterOptionsRaw).toHaveBeenCalledWith(ORG_ID, undefined);
      expect(result.deviceStatuses).toEqual(['All', 'Planned', 'Staged', 'Active', 'Maintenance']);
      expect(result.statuses).toEqual(['Inventory', 'Provisioned', 'Queued']);
      expect(result.gpuCounts).toEqual([2, 8]);
      expect(result.memorySizes).toEqual([1, 2]);
      expect(result.healthStates).toEqual(['Healthy', 'Unhealthy']);
      expect(ServerFilterOptionsSchema.parse(result)).toEqual(result);
    });

    it('remaps inventory to Queued only through the active-deployment branch', async () => {
      mockOrganizationsService.getOrganization.mockResolvedValue({ id: ORG_ID });
      vi.spyOn(BaremetalRecord, 'getServerFilterOptionsRaw').mockResolvedValue({
        gpuCounts: [],
        gpuModels: [],
        memorySizes: [],
        statusTuples: [
          { rawStatus: 'inventory', deviceRole: DeviceRole.Server, hasActiveDeployment: false },
          { rawStatus: 'offline', deviceRole: DeviceRole.Server, hasActiveDeployment: true },
        ],
      });

      const result = await service.getServerFilterOptions(ORG_ID);

      expect(result.statuses).toEqual(['Inventory', 'Offline']);
      expect(result.statuses).not.toContain('Queued');
    });
  });

  describe('getEcoModeStatus', () => {
    it('returns eco_mode from the Server extension when enabled', async () => {
      const record = { data: { id: 'device-uuid-1', server: { ecoMode: true } } };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);

      const result = await service.getEcoModeStatus('device-uuid-1');

      expect(result).toBe(true);
    });

    it('returns eco_mode from the Server extension when disabled', async () => {
      const record = { data: { id: 'device-uuid-1', server: { ecoMode: false } } };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);

      const result = await service.getEcoModeStatus('device-uuid-1');

      expect(result).toBe(false);
    });
  });

  describe('provisionServer', () => {
    it('rejects a caller lacking inventory:create before any provisioning work', async () => {
      mockContextService.requirePermission.mockImplementation(() => {
        throw new ForbiddenException();
      });
      const findSpy = vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow');

      await expect(
        service.provisionServer('device-uuid-1', { deploymentName: 'test', operatingSystem: 'ubuntu-24-04' } as any),
      ).rejects.toThrow(ForbiddenException);

      expect(mockContextService.requirePermission).toHaveBeenCalledWith('inventory', 'create');
      expect(findSpy).not.toHaveBeenCalled();
      expect(mockLifecycleService.requestProvision).not.toHaveBeenCalled();
    });

    it('should throw NotFoundException when the device is not found', async () => {
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockRejectedValue(new NotFoundException('Device not found'));

      await expect(
        service.provisionServer('missing-uuid', {
          deploymentName: 'test',
          operatingSystem: 'ubuntu-24-04' as any,
        } as any),
      ).rejects.toThrow(NotFoundException);

      expect(mockLifecycleService.requestProvision).not.toHaveBeenCalled();
    });

    it('should delegate to lifecycleService.requestProvision for the resolved device', async () => {
      const record = { data: { id: 'device-uuid-1' }, applyCoreUpdate: vi.fn() };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockCloudInitProcessor.process.mockReturnValue('cloud-init-content');
      mockLifecycleService.requestProvision.mockResolvedValue({ data: { id: 'job-1' } });

      const result = await service.provisionServer('device-uuid-1', {
        deploymentName: 'test',
        operatingSystem: 'ubuntu-24-04' as any,
        sshKeyIds: ['k1'],
        diskLayouts: undefined,
        contractType: ContractType.RESERVED_ROLLING,
      } as any);

      expect(mockLifecycleService.requestProvision).toHaveBeenCalledWith(
        expect.objectContaining({
          deviceId: 'device-uuid-1',
          userId: USER_ID,
          organizationId: ORG_ID,
          operatingSystemSlug: 'ubuntu-24-04',
          cloudInit: 'cloud-init-content',
          customizations: null,
          tee: false,
          passwordHash: null,
          source: RequestSource.UI,
        }),
      );
      expect(result).toEqual({ data: { id: 'job-1' } });
    });

    it('forwards the device storageDrives to the homogeneity check', async () => {
      const storageDrives = [{ id: 'drive-1', name: 'nvme0n1' }];
      const diskLayouts = [{ config: 'lvm', format: 'ext4', mountpoint: '/', diskType: 'nvme', disks: ['nvme0n1'] }];
      const record = { data: { id: 'device-uuid-1', storageDrives } };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockCloudInitProcessor.process.mockReturnValue('cloud-init-content');
      mockLifecycleService.requestProvision.mockResolvedValue({ id: 'job-1' });

      await service.provisionServer('device-uuid-1', {
        deploymentName: 'test',
        operatingSystem: 'ubuntu-24-04' as any,
        sshKeyIds: ['k1'],
        diskLayouts,
        contractType: ContractType.RESERVED_ROLLING,
      } as any);

      expect(mockProvisionValidator.validateDiskLayouts).toHaveBeenCalledWith(diskLayouts, 'provision');
      expect(mockProvisionValidator.validateDiskGroupHomogeneity).toHaveBeenCalledWith(diskLayouts, storageDrives);
      expect(mockProvisionValidator.validateDiskGroupSizeLimits).toHaveBeenCalledWith(diskLayouts, storageDrives);
    });

    it('validates flattened customizations against the device hardware and forwards them', async () => {
      const record = {
        data: {
          id: 'device-uuid-1',
          cpus: [{ model: 'EPYC', architecture: 'x86_64', coreCount: 64, threadCount: 128 }],
          gpus: [{ model: 'NVIDIA H100 80GB' }],
          server: { teeEnabled: true, teeCapable: TeeCapability.TRUE },
        },
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockCloudInitProcessor.process.mockReturnValue('cloud-init-content');
      mockLifecycleService.requestProvision.mockResolvedValue({ id: 'job-1' });

      await service.provisionServer('device-uuid-1', {
        deploymentName: 'test',
        operatingSystem: 'ubuntu-noble-vanilla' as any,
        sshKeyIds: ['k1'],
        customizations: { gpuDriver: 'nvidia-driver-580', miscSoftware: ['docker'] },
        contractType: ContractType.RESERVED_ROLLING,
      } as any);

      expect(mockProvisionValidator.validateCustomizations).toHaveBeenCalledWith(
        ['nvidia-driver-580', 'docker'],
        'NVIDIA H100 80GB',
        true,
        'ubuntu-noble-vanilla',
        'amd64',
        null,
      );
      expect(mockLifecycleService.requestProvision).toHaveBeenCalledWith(
        expect.objectContaining({ customizations: ['nvidia-driver-580', 'docker'], tee: false }),
      );
    });

    it('forwards tee: true when explicitly set on a TEE-capable device', async () => {
      const record = {
        data: {
          id: 'device-uuid-1',
          cpus: [{ model: 'EPYC', architecture: 'x86_64', coreCount: 64, threadCount: 128 }],
          gpus: [{ model: 'NVIDIA H100 80GB' }],
          server: { teeEnabled: true, teeCapable: TeeCapability.TRUE },
        },
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockCloudInitProcessor.process.mockReturnValue('cloud-init-content');
      mockLifecycleService.requestProvision.mockResolvedValue({ id: 'job-1' });

      await service.provisionServer('device-uuid-1', {
        deploymentName: 'test',
        operatingSystem: 'ipxe-custom' as any,
        sshKeyIds: ['k1'],
        tee: true,
        contractType: ContractType.RESERVED_ROLLING,
      } as any);

      expect(mockLifecycleService.requestProvision).toHaveBeenCalledWith(expect.objectContaining({ tee: true }));
    });

    it('forwards tee: true on a standard OS when device is TEE-capable', async () => {
      const record = {
        data: {
          id: 'device-uuid-1',
          cpus: [{ model: 'EPYC', architecture: 'x86_64', coreCount: 64, threadCount: 128 }],
          gpus: [{ model: 'NVIDIA H100 80GB' }],
          server: { teeEnabled: true, teeCapable: TeeCapability.TRUE },
        },
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockCloudInitProcessor.process.mockReturnValue('cloud-init-content');
      mockLifecycleService.requestProvision.mockResolvedValue({ id: 'job-1' });

      await service.provisionServer('device-uuid-1', {
        deploymentName: 'test',
        operatingSystem: 'ubuntu-24-04' as any,
        sshKeyIds: ['k1'],
        tee: true,
        contractType: ContractType.RESERVED_ROLLING,
      } as any);

      expect(mockLifecycleService.requestProvision).toHaveBeenCalledWith(expect.objectContaining({ tee: true }));
    });

    it('rejects tee: true when device is not TEE-capable', async () => {
      const record = {
        data: {
          id: 'device-uuid-1',
          server: { teeEnabled: false, teeCapable: TeeCapability.UNVERIFIED },
        },
      };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);

      await expect(
        service.provisionServer('device-uuid-1', {
          deploymentName: 'test',
          operatingSystem: 'ipxe-custom' as any,
          sshKeyIds: ['k1'],
          tee: true,
          contractType: ContractType.RESERVED_ROLLING,
        } as any),
      ).rejects.toThrow('TEE is not supported on this device');

      expect(mockLifecycleService.requestProvision).not.toHaveBeenCalled();
    });

    it.each([
      { name: 'the tee flag', operatingSystem: 'ubuntu-noble-vanilla', tee: true },
      { name: 'a tee base variant', operatingSystem: 'ubuntu-noble-tee', tee: false },
    ])(
      'rejects $name when the device is TEE-capable but its first gpu is not eligible',
      async ({ operatingSystem, tee }) => {
        const record = {
          data: {
            id: 'device-uuid-1',
            gpus: [{ model: 'NVIDIA A100 80GB' }],
            server: { teeEnabled: false, teeCapable: TeeCapability.TRUE },
          },
        };
        vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);

        await expect(
          service.provisionServer('device-uuid-1', {
            deploymentName: 'test',
            operatingSystem: operatingSystem as any,
            sshKeyIds: ['k1'],
            tee,
            contractType: ContractType.RESERVED_ROLLING,
          } as any),
        ).rejects.toThrow('TEE is not supported on this device');

        expect(mockLifecycleService.requestProvision).not.toHaveBeenCalled();
      },
    );

    it('defaults omitted contractType to Reserved Rolling and provisions', async () => {
      const record = { data: { id: 'device-uuid-1' }, applyCoreUpdate: vi.fn() };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockCloudInitProcessor.process.mockReturnValue('cloud-init-content');
      mockLifecycleService.requestProvision.mockResolvedValue({ data: { id: 'job-1' } });

      await service.provisionServer('device-uuid-1', {
        deploymentName: 'test',
        operatingSystem: 'ubuntu-24-04' as any,
        sshKeyIds: ['k1'],
      } as any);

      expect(mockLifecycleService.requestProvision).toHaveBeenCalledWith(
        expect.objectContaining({ deviceId: 'device-uuid-1', isInterruptible: false }),
      );
    });

    it('rejects On Demand with the Reserved Rolling message', async () => {
      const record = { data: { id: 'device-uuid-1' }, applyCoreUpdate: vi.fn() };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockCloudInitProcessor.process.mockReturnValue('cloud-init-content');

      await expect(
        service.provisionServer('device-uuid-1', {
          deploymentName: 'test',
          operatingSystem: 'ubuntu-24-04' as any,
          sshKeyIds: ['k1'],
          contractType: ContractType.ON_DEMAND,
        } as any),
      ).rejects.toMatchObject({
        response: {
          message: "This device isn't available for On Demand contract type, please use Reserved Rolling",
        },
      });
      expect(mockLifecycleService.requestProvision).not.toHaveBeenCalled();
    });

    it('rejects Interruptible with the Reserved Rolling message', async () => {
      const record = { data: { id: 'device-uuid-1' }, applyCoreUpdate: vi.fn() };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      mockCloudInitProcessor.process.mockReturnValue('cloud-init-content');

      await expect(
        service.provisionServer('device-uuid-1', {
          deploymentName: 'test',
          operatingSystem: 'ubuntu-24-04' as any,
          sshKeyIds: ['k1'],
          contractType: ContractType.INTERRUPTIBLE,
          isInterruptible: true,
        } as any),
      ).rejects.toMatchObject({
        response: {
          message: "This device isn't available for Interruptible contract type, please use Reserved Rolling",
        },
      });
      expect(mockLifecycleService.requestProvision).not.toHaveBeenCalled();
    });

    it('propagates BadRequestException from resolveZoneBuildId on provision', async () => {
      const record = { data: { id: 'device-uuid-1', zoneId: 'zone-1' } };
      vi.spyOn(BaremetalRecord, 'findByDeviceIdOrThrow').mockResolvedValue(record as unknown as BaremetalRecord);
      vi.mocked(resolveZoneBuildId).mockRejectedValueOnce(new BadRequestException('zone deleted'));

      await expect(
        service.provisionServer('device-uuid-1', {
          deploymentName: 'test',
          operatingSystem: 'ubuntu-24-04' as any,
          sshKeyIds: ['k1'],
          contractType: ContractType.RESERVED_ROLLING,
        } as any),
      ).rejects.toThrow(BadRequestException);

      expect(mockLifecycleService.requestProvision).not.toHaveBeenCalled();
    });
  });
});
