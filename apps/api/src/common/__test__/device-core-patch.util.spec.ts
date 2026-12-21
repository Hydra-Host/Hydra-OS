// Proves the shared device-core write: which columns a role update may write, and what refuses one.
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { DeviceCoreUpdateSchema } from '@repo/api-client';
import { DeviceStatus } from '@repo/database';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildDeviceCorePatch, checkDeviceCoreUpdate, saveDeviceCoreUpdate } from '../device-core-patch.util';

describe('buildDeviceCorePatch', () => {
  it('keeps only the device columns that were sent', () => {
    expect(
      buildDeviceCorePatch({
        name: 'SW-1',
        systemSerial: null,
        status: DeviceStatus.MAINTENANCE,
        zoneId: undefined,
        nickname: '<b>core</b>',
      }),
    ).toEqual({ name: 'SW-1', systemSerial: null, status: DeviceStatus.MAINTENANCE, nickname: 'bcoreb' });
  });

  it('copies every schema key and drops the role columns a role update input also carries', () => {
    const input = {
      name: 'SW-1',
      nickname: null,
      systemSerial: 'SN-1',
      chassisSerial: 'CH-1',
      assetTag: 'AT-1',
      description: 'notes',
      status: DeviceStatus.ACTIVE,
      deviceModelId: '00000000-0000-4000-8000-000000000001',
      zoneId: '00000000-0000-4000-8000-000000000002',
    };
    expect(Object.keys(input).sort()).toEqual(Object.keys(DeviceCoreUpdateSchema.shape).sort());
    const switchInput = { ...input, switchRole: 'leaf' };

    expect(buildDeviceCorePatch(switchInput)).toEqual(input);
  });

  it('clears a nickname that sanitizes to nothing', () => {
    expect(buildDeviceCorePatch({ nickname: '<>' })).toEqual({ nickname: null });
  });
});

describe('checkDeviceCoreUpdate', () => {
  const client = {
    $executeRaw: vi.fn(),
    $transaction: vi.fn(),
    device: { findFirst: vi.fn() },
    deviceModel: { findUnique: vi.fn() },
    zone: { findUnique: vi.fn() },
    deviceRackAssignment: { findFirst: vi.fn() },
  };
  const device = {
    id: 'dev-1',
    supplierId: 'org-1',
    name: 'SW-1',
    systemSerial: 'SN-1',
    chassisSerial: null,
    assetTag: null,
    status: DeviceStatus.ACTIVE,
    deviceModelId: null,
    zoneId: 'zone-1',
  };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest(client, () => ({ organizationId: 'org-1', permissions: new Set() }));
  });

  it('reports only the fields whose value changes and skips checks for resent values', async () => {
    client.device.findFirst.mockResolvedValue(null);

    const change = await checkDeviceCoreUpdate(device, {
      name: 'SW-2',
      systemSerial: 'SN-1',
      status: DeviceStatus.ACTIVE,
      zoneId: 'zone-1',
    });

    expect(change).toEqual({ deviceId: 'dev-1', fields: ['name'], displayFields: [], previousZoneId: 'zone-1' });
    expect(client.device.findFirst).not.toHaveBeenCalled();
    expect(client.zone.findUnique).not.toHaveBeenCalled();
  });

  it('leaves the display-only nickname and description out of the reported fields', async () => {
    client.device.findFirst.mockResolvedValue(null);
    client.deviceModel.findUnique.mockResolvedValue({ id: 'model-2' });
    const unzoned = { ...device, zoneId: null };

    const change = await checkDeviceCoreUpdate(unzoned, {
      name: 'SW-2',
      nickname: 'core',
      systemSerial: 'SN-2',
      chassisSerial: 'CH-2',
      assetTag: 'AT-2',
      description: 'notes',
      status: DeviceStatus.MAINTENANCE,
      deviceModelId: 'model-2',
    });

    expect(change.fields).toEqual(['name', 'systemSerial', 'chassisSerial', 'assetTag', 'status', 'deviceModelId']);
  });

  it('reports a changed nickname or description as display fields, and skips a resent one', async () => {
    const stored = { ...device, nickname: 'core', description: 'notes' };

    const change = await checkDeviceCoreUpdate(stored, { nickname: 'core', description: 'new notes' });

    expect(change).toMatchObject({ fields: [], displayFields: ['description'] });
  });

  it('refuses a serial another live device holds', async () => {
    client.device.findFirst.mockResolvedValue({ systemSerial: 'SN-9', chassisSerial: null, assetTag: null });

    await expect(checkDeviceCoreUpdate(device, { systemSerial: 'SN-9' })).rejects.toThrow(
      new ConflictException('Another device already has this system serial'),
    );
  });

  it('refuses an asset tag another live device holds', async () => {
    client.device.findFirst.mockResolvedValue({ systemSerial: null, chassisSerial: null, assetTag: 'AT-9' });

    await expect(checkDeviceCoreUpdate(device, { assetTag: 'AT-9' })).rejects.toThrow(
      new ConflictException('Another device already has this asset tag'),
    );
  });

  it('refuses an unknown device model', async () => {
    client.deviceModel.findUnique.mockResolvedValue(null);

    await expect(checkDeviceCoreUpdate(device, { deviceModelId: 'model-x' })).rejects.toBeInstanceOf(NotFoundException);
  });

  it('only accepts a live zone of the device supplier', async () => {
    client.zone.findUnique.mockResolvedValue({ id: 'zone-2', organizationId: 'org-2', deletedAt: null });

    await expect(checkDeviceCoreUpdate(device, { zoneId: 'zone-2' })).rejects.toThrow('Zone not found');
  });

  it('refuses a zone move while the device is racked', async () => {
    client.zone.findUnique.mockResolvedValue({ id: 'zone-2', organizationId: 'org-1', deletedAt: null });
    client.deviceRackAssignment.findFirst.mockResolvedValue({ id: 'ra-1' });

    await expect(checkDeviceCoreUpdate(device, { zoneId: 'zone-2' })).rejects.toBeInstanceOf(ConflictException);
    expect(client.deviceRackAssignment.findFirst).toHaveBeenCalledWith({
      where: { deviceId: device.id, deletedAt: null },
      select: { id: true },
    });
  });

  it('locks only the identifiers that change before checking them', async () => {
    client.device.findFirst.mockResolvedValue(null);

    await checkDeviceCoreUpdate(device, { systemSerial: 'SN-1', assetTag: 'AT-2' }, client as never);

    expect(client.$executeRaw.mock.calls.map((call) => call.slice(1))).toEqual([['device-identifier:assetTag:AT-2']]);
    expect(client.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      client.device.findFirst.mock.invocationCallOrder[0],
    );
  });

  it('checks, patches and saves the record in one transaction', async () => {
    client.$transaction.mockImplementation((fn: (tx: typeof client) => Promise<unknown>) => fn(client));
    client.device.findFirst.mockResolvedValue(null);
    const record = { data: device, save: vi.fn().mockResolvedValue(undefined) };
    const applyPatch = vi.fn();

    const result = await saveDeviceCoreUpdate(record, { assetTag: 'AT-2' }, applyPatch);

    expect(result.change.fields).toEqual(['assetTag']);
    expect(client.$executeRaw).toHaveBeenCalledTimes(1);
    expect(applyPatch).toHaveBeenCalled();
    expect(record.save).toHaveBeenCalledWith({ tx: client });
  });
});
