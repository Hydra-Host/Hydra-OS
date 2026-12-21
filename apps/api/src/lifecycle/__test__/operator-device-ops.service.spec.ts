import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { LayerRecord } from '@repo/layers';
import { createLoggerMock, createLoggerProvidersForTest } from 'src/common/logger-test-utils';
import { ConfigAtomWriter } from 'src/common/redis/config-atom-writer.service';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { RescueModeService } from 'src/deployments/rescue-mode.service';
import { DeviceSecretService } from 'src/device-secret/device-secret.service';
import { BaremetalRecord } from 'src/devices/baremetal.record';
import {
  mockDeployment,
  mockDevice,
  mockDeviceMetadata,
  mockRescueLiveOs,
  mockSshKeys,
  mockSupplyOrganizationMembership,
  mockUser,
} from 'src/prisma/fixtures';
import { PrismaClient } from 'src/prisma/prisma.client';
import { GpuValidationService } from 'src/zctrl/benchmarks/gpu-validation.service';
import { DeviceContextService } from 'src/zctrl/device-context.service';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LiveOsReader } from 'src/zctrl/device-record/live-os.reader';
import { ZctrlInventoryCollectionService } from 'src/zctrl/lifecycle/inventory-collection.service';
import { ZctrlPowerControlService } from 'src/zctrl/lifecycle/power-control.service';
import { ServerTokenService } from 'src/zctrl/server-token/server-token.service';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import { MaintenanceGateService } from '../maintenance-gate.service';
import { OperatorDeviceOpsService } from '../operator-device-ops.service';

function createMockRecord() {
  return {
    data: { id: mockDeployment.id, isLocked: false },
    save: vi.fn().mockResolvedValue(undefined),
    setRescueLayer: vi.fn().mockReturnThis(),
  };
}

describe('OperatorDeviceOpsService', () => {
  let service: OperatorDeviceOpsService;
  let mockRebootDevice: Mock;
  let mockServerTokenWrite: Mock;
  let mockDeviceRecordWrite: Mock;
  let mockResolveZoneContext: Mock;
  let mockResolveBmcZoneContext: Mock;
  let mockConfigAtomSetString: Mock;
  let mockConfigAtomDelKey: Mock;
  let mockStartInventoryCollection: Mock;
  let mockRunGpuValidation: Mock;
  let mockLoggerWarn: Mock;
  let rescueModeService: RescueModeService;
  const maintenanceGate = {
    assertDeviceNotUnderMaintenance: vi.fn<(deviceId: string) => Promise<void>>(),
    activeWindowMessage: vi.fn<(deviceId: string) => Promise<string | null>>(),
  };

  const deviceId = mockDevice.id;

  function buildAggregate(overrides: Record<string, unknown> = {}) {
    return {
      ...mockDeployment,
      isLocked: false,
      rescueLayer: null,
      lifecycleActions: [],
      lifecycleJobs: [],
      server: {
        lifecycleStatus: 'PROVISIONED',
        updatedAt: new Date(),
        device: {
          ...mockDevice,
          ...mockDeviceMetadata,
          status: 'PROVISIONED',
        },
      },
      deploymentKeys: mockSshKeys.map((key) => ({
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
      })),
      ...overrides,
    } as any;
  }

  beforeEach(async () => {
    vi.spyOn(BaremetalRecord, 'createJob').mockResolvedValue({ id: 'job-1' } as never);
    mockRebootDevice = vi.fn().mockResolvedValue(undefined);
    mockServerTokenWrite = vi.fn().mockResolvedValue({ cipher: 'c', signature: 's' });
    mockDeviceRecordWrite = vi.fn().mockResolvedValue({ written: true });
    mockResolveZoneContext = vi.fn().mockResolvedValue({ zoneId: 'zone-1' });
    mockResolveBmcZoneContext = vi.fn().mockResolvedValue({ zoneId: 'zone-1' });
    mockConfigAtomSetString = vi.fn().mockResolvedValue(undefined);
    mockConfigAtomDelKey = vi.fn().mockResolvedValue(undefined);
    mockStartInventoryCollection = vi.fn().mockResolvedValue({ jobId: 'discovery-1' });
    mockRunGpuValidation = vi.fn().mockResolvedValue({ enqueued: true, plan_id: 'p', test_run_id: 't' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OperatorDeviceOpsService,
        RescueModeService,
        { provide: MaintenanceGateService, useValue: maintenanceGate },
        {
          provide: ZctrlInventoryCollectionService,
          useValue: { startInventoryCollection: mockStartInventoryCollection },
        },
        { provide: GpuValidationService, useValue: { runGpuValidation: mockRunGpuValidation } },
        {
          provide: DeviceContextService,
          useValue: { resolveZoneContext: mockResolveZoneContext, resolveBmcZoneContext: mockResolveBmcZoneContext },
        },
        { provide: ZctrlPowerControlService, useValue: { rebootDevice: mockRebootDevice } },
        { provide: ServerTokenService, useValue: { writeForDeviceBestEffort: mockServerTokenWrite } },
        { provide: DeviceRecordPublisher, useValue: { writeForDevice: mockDeviceRecordWrite } },
        {
          provide: LiveOsReader,
          useValue: { forDevice: vi.fn().mockResolvedValue({ slug: 'brokkr-live', source: 'default' }) },
        },
        {
          provide: ConfigAtomWriter,
          useValue: { setString: mockConfigAtomSetString, delKey: mockConfigAtomDelKey },
        },
        { provide: 'LoggerServiceRescueModeService', useValue: createLoggerMock() },
        ...createLoggerProvidersForTest(),
      ],
    }).compile();

    service = module.get(OperatorDeviceOpsService);
    rescueModeService = module.get(RescueModeService);
    mockLoggerWarn = module.get<{ warn: Mock }>('LoggerServiceRescueModeService').warn;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('forceDiscovery', () => {
    it('resolves the zone behind the BMC gate and starts inventory collection', async () => {
      await expect(service.forceDiscovery(deviceId)).resolves.toEqual({ jobId: 'discovery-1' });
      expect(mockResolveBmcZoneContext).toHaveBeenCalledWith(deviceId);
      expect(mockStartInventoryCollection).toHaveBeenCalledWith(deviceId, 'zone-1', 'manual');
    });

    it('rejects a BMC-less device with 400 and never enqueues the collection', async () => {
      mockResolveBmcZoneContext.mockRejectedValue(
        new BadRequestException(`Device ${deviceId} has no IPv4 IPMI address on its management interface`),
      );

      await expect(service.forceDiscovery(deviceId)).rejects.toThrow(/has no IPv4 IPMI address/);
      expect(mockStartInventoryCollection).not.toHaveBeenCalled();
    });
  });

  describe('forceDiscovery with the real DeviceContextService', () => {
    let findUnique: Mock;
    let realService: OperatorDeviceOpsService;

    beforeEach(async () => {
      findUnique = vi.fn();
      const module = await Test.createTestingModule({
        providers: [
          OperatorDeviceOpsService,
          DeviceContextService,
          { provide: PrismaClient, useValue: { device: { findUnique } } },
          { provide: DeviceSecretService, useValue: { getCurrentSealedByKind: vi.fn().mockResolvedValue(null) } },
          {
            provide: ZctrlInventoryCollectionService,
            useValue: { startInventoryCollection: mockStartInventoryCollection },
          },
          { provide: GpuValidationService, useValue: { runGpuValidation: mockRunGpuValidation } },
          { provide: RescueModeService, useValue: {} },
        ],
      }).compile();
      realService = module.get(OperatorDeviceOpsService);
    });

    it('answers 400 for a device with no management interface and enqueues nothing', async () => {
      findUnique.mockResolvedValue({ id: deviceId, zoneId: 'zone-1', supplier: { id: 'supplier-1' }, interfaces: [] });

      await expect(realService.forceDiscovery(deviceId)).rejects.toThrow(BadRequestException);
      expect(mockStartInventoryCollection).not.toHaveBeenCalled();
    });

    it('enqueues for a device with a BMC IPv4 even without a stored BMC credential', async () => {
      findUnique.mockResolvedValue({
        id: deviceId,
        zoneId: 'zone-1',
        supplier: { id: 'supplier-1' },
        interfaces: [{ mgmtOnly: true, ipAddresses: [{ address: '10.0.0.5/24' }] }],
      });

      await expect(realService.forceDiscovery(deviceId)).resolves.toEqual({ jobId: 'discovery-1' });
      expect(mockStartInventoryCollection).toHaveBeenCalledWith(deviceId, 'zone-1', 'manual');
    });
  });

  describe('runGpuValidation', () => {
    it('delegates to GpuValidationService with the profile and tiers', async () => {
      await service.runGpuValidation(deviceId, { profile: 'quick', tiers: ['health'] });
      expect(mockRunGpuValidation).toHaveBeenCalledWith(deviceId, { profile: 'quick', tiers: ['health'] });
    });
  });

  describe('activateRescueMode', () => {
    it('404s when there is no active deployment', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(null);
      await expect(service.activateRescueMode(deviceId)).rejects.toThrow(NotFoundException);
      expect(mockRebootDevice).not.toHaveBeenCalled();
    });

    it('rejects locked deployments', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(buildAggregate({ isLocked: true }));
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      await expect(service.activateRescueMode(deviceId)).rejects.toThrow(BadRequestException);
      expect(mockRebootDevice).not.toHaveBeenCalled();
    });

    it('rejects mid-lifecycle deployments', async () => {
      const aggregate = buildAggregate();
      aggregate.server.lifecycleStatus = 'PROVISIONING';
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(aggregate);
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      await expect(service.activateRescueMode(deviceId)).rejects.toThrow(BadRequestException);
      expect(mockRebootDevice).not.toHaveBeenCalled();
    });

    it('404s when the live OS layer row is missing', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(buildAggregate());
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(null);
      await expect(service.activateRescueMode(deviceId, 'brokkr-live-light')).rejects.toThrow(NotFoundException);
      expect(mockRebootDevice).not.toHaveBeenCalled();
    });

    it('rejects when already in the requested rescue layer', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(
        buildAggregate({ rescueLayer: mockRescueLiveOs }),
      );
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as never);
      await expect(service.activateRescueMode(deviceId)).rejects.toThrow(BadRequestException);
      expect(mockRebootDevice).not.toHaveBeenCalled();
    });

    it('starts an operator rescue that clears the renter keys, sets the rescue layer, and reboots', async () => {
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(buildAggregate());
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(record as never);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as never);
      const activate = vi.spyOn(rescueModeService, 'activate');

      await service.activateRescueMode(deviceId);

      expect(activate).toHaveBeenCalledWith(expect.objectContaining({ access: 'operator' }));
      expect(mockConfigAtomDelKey).toHaveBeenCalledWith('zone-1', `device:${deviceId}:rescue:ssh_pub_keys`);
      expect(mockConfigAtomSetString).not.toHaveBeenCalled();
      expect(record.setRescueLayer).toHaveBeenCalledWith(mockRescueLiveOs.id);
      expect(record.save).toHaveBeenCalled();
      expect(mockServerTokenWrite).toHaveBeenCalledWith(deviceId, {
        requestId: 'job-1',
        opLabel: 'admin rescue activate',
      });
      expect(BaremetalRecord.createJob).toHaveBeenCalledWith(expect.objectContaining({ deviceId }));
      expect(mockRebootDevice).toHaveBeenCalledWith(deviceId, 'job-1', { bootDevice: 'pxe' });
    });

    it('accepts the light live OS slug', async () => {
      const lightLayer = { ...mockRescueLiveOs, id: 'light-id', slug: 'brokkr-live-light' };
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(buildAggregate());
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(record as never);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(lightLayer as never);

      await service.activateRescueMode(deviceId, 'brokkr-live-light');

      expect(LayerRecord.findBySlug).toHaveBeenCalledWith('brokkr-live-light');
      expect(record.setRescueLayer).toHaveBeenCalledWith('light-id');
    });

    it('refuses a slug that is not a live OS', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(buildAggregate());
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      const findBySlug = vi.spyOn(LayerRecord, 'findBySlug');

      await expect(service.activateRescueMode(deviceId, 'custom-rescue')).rejects.toThrow(BadRequestException);
      expect(findBySlug).not.toHaveBeenCalled();
      expect(mockRebootDevice).not.toHaveBeenCalled();
    });
  });

  describe('deactivateRescueMode', () => {
    it('clears any rescue layer and reboots', async () => {
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(
        buildAggregate({ rescueLayer: mockRescueLiveOs }),
      );
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(record as never);

      await service.deactivateRescueMode(deviceId);

      expect(record.setRescueLayer).toHaveBeenCalledWith(null);
      expect(mockConfigAtomDelKey).toHaveBeenCalledWith('zone-1', `device:${deviceId}:rescue:ssh_pub_keys`);
      expect(mockRebootDevice).toHaveBeenCalledWith(deviceId, expect.any(String), { bootDevice: 'pxe' });
    });

    it('exits a rescue on the light live OS', async () => {
      const lightLayer = { ...mockRescueLiveOs, id: 'light-id', slug: 'brokkr-live-light', name: 'Light' };
      const record = createMockRecord();
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(
        buildAggregate({ rescueLayer: lightLayer }),
      );
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(record as never);

      await expect(service.deactivateRescueMode(deviceId)).resolves.toBeUndefined();
      expect(record.setRescueLayer).toHaveBeenCalledWith(null);
    });

    it('rejects when not in rescue mode', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(buildAggregate({ rescueLayer: null }));
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      await expect(service.deactivateRescueMode(deviceId)).rejects.toThrow(BadRequestException);
      expect(mockRebootDevice).not.toHaveBeenCalled();
    });

    it('rejects locked deployments', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(
        buildAggregate({ isLocked: true, rescueLayer: mockRescueLiveOs }),
      );
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      await expect(service.deactivateRescueMode(deviceId)).rejects.toThrow(BadRequestException);
      expect(mockRebootDevice).not.toHaveBeenCalled();
    });

    it('still reboots when redis key delete fails', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(
        buildAggregate({ rescueLayer: mockRescueLiveOs }),
      );
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      mockConfigAtomDelKey.mockRejectedValueOnce(new Error('redis down'));

      await expect(service.deactivateRescueMode(deviceId)).resolves.toBeUndefined();
      expect(mockLoggerWarn).toHaveBeenCalled();
      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });
  });

  describe.each([
    ['device window', 'Swapping DIMMs'],
    ['zone window', 'Zone power work'],
  ])('rescue under a %s', (_kind, message) => {
    beforeEach(() => {
      maintenanceGate.assertDeviceNotUnderMaintenance.mockReset();
      maintenanceGate.activeWindowMessage.mockReset();
      maintenanceGate.assertDeviceNotUnderMaintenance.mockRejectedValue(new ConflictException(message));
      maintenanceGate.activeWindowMessage.mockResolvedValue(message);
    });

    it('activate reaches the rescue service and resolves', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(buildAggregate());
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      vi.spyOn(LayerRecord, 'findBySlug').mockResolvedValue(mockRescueLiveOs as never);
      const activate = vi.spyOn(rescueModeService, 'activate');

      await expect(service.activateRescueMode(deviceId)).resolves.toBeUndefined();

      expect(activate).toHaveBeenCalledOnce();
      expect(maintenanceGate.assertDeviceNotUnderMaintenance).not.toHaveBeenCalled();
      expect(maintenanceGate.activeWindowMessage).not.toHaveBeenCalled();
      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });

    it('deactivate reaches the rescue service and resolves', async () => {
      vi.spyOn(DeploymentRecord, 'findAggregateUnscoped').mockResolvedValue(
        buildAggregate({ rescueLayer: mockRescueLiveOs }),
      );
      vi.spyOn(DeploymentRecord, 'findOneUnscoped').mockResolvedValue(createMockRecord() as never);
      const deactivate = vi.spyOn(rescueModeService, 'deactivate');

      await expect(service.deactivateRescueMode(deviceId)).resolves.toBeUndefined();

      expect(deactivate).toHaveBeenCalledOnce();
      expect(maintenanceGate.assertDeviceNotUnderMaintenance).not.toHaveBeenCalled();
      expect(maintenanceGate.activeWindowMessage).not.toHaveBeenCalled();
      expect(mockRebootDevice).toHaveBeenCalledOnce();
    });
  });
});
