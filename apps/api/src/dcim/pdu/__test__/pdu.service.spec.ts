import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { DeviceRole, DeviceStatus, PduPowerStatus, Prisma } from '@repo/database';
import { DeviceTelemetrySync } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { TagAssignmentRepository } from '@repo/tags';
import { DeviceCoreUpdateEffects } from 'src/device-telemetry/device-core-update-effects.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@repo/device-domain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@repo/device-domain')>()),
  loadPduPowerUtilization: vi.fn(async () => ({ data: [], unattributedOutlets: 0 })),
}));

import { loadPduPowerUtilization } from '@repo/device-domain';
import { PduService } from '../pdu.service';

describe('PduService.powerUtilization', () => {
  const findFirst = vi.fn();
  const deviceId = 'dev-pdu-1';

  const pduRow = (supplierId: string | null) => ({
    id: deviceId,
    name: 'PHX1-PDU-1',
    nickname: null,
    systemSerial: null,
    chassisSerial: null,
    serial: null,
    baseboardSerial: null,
    systemUuid: null,
    productSku: null,
    assetTag: null,
    description: null,
    role: DeviceRole.PDU,
    status: DeviceStatus.ACTIVE,
    egressType: null,
    architecture: null,
    uefiBoot: null,
    secureBootEnabled: null,
    iommuEnabled: null,
    sriovEnabled: null,
    zoneId: 'zone-1',
    organizationId: null,
    supplierId,
    deviceModelId: null,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    pdu: {
      id: 'pdu-1',
      outletCount: 24,
      ratedAmperage: 30,
      voltageType: '208V',
      powerStatus: PduPowerStatus.On,
      switchable: null,
    },
    supplier: null,
    zone: { id: 'zone-1', name: 'PHX1', uuidSuffix: 'abcde', region: null },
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
  });

  let service: PduService;

  beforeEach(async () => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ device: { findFirst } }, () => ({
      organizationId: 'org-1',
      permissions: new Set(['device:read']),
    }));
    const module = await Test.createTestingModule({
      providers: [
        PduService,
        { provide: TagAssignmentRepository, useValue: { tagsByObject: vi.fn() } },
        {
          provide: DeviceTelemetrySync,
          useValue: createDeviceTelemetrySyncMock(),
        },
        { provide: DeviceCoreUpdateEffects, useValue: { applied: vi.fn() } },
      ],
    }).compile();
    service = module.get(PduService);
  });

  afterEach(() => vi.restoreAllMocks());

  it.each([['org-1'], [null]])('scopes far devices to the pdu supplier %s', async (supplierId) => {
    findFirst.mockResolvedValue(pduRow(supplierId));

    const result = await service.powerUtilization(deviceId);

    const expected = Prisma.sql` AND fd."supplierId" IS NOT DISTINCT FROM ${supplierId}`;
    const scope = vi.mocked(loadPduPowerUtilization).mock.calls[0]?.[2];
    expect(vi.mocked(loadPduPowerUtilization).mock.calls[0]?.[1]).toBe(deviceId);
    expect(scope?.sql).toBe(expected.sql);
    expect(scope?.values).toEqual([supplierId]);
    expect(result).toEqual({ data: [], unattributedOutlets: 0 });
  });

  it('does not load utilization when the pdu is not visible', async () => {
    findFirst.mockResolvedValue(null);

    await expect(service.powerUtilization(deviceId)).rejects.toThrow('PDU not found');
    expect(loadPduPowerUtilization).not.toHaveBeenCalled();
  });
});
