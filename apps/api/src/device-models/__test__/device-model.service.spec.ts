import { ForbiddenException } from '@nestjs/common';
import { DeviceRole } from '@repo/database';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceModelRecord } from '../device-model.record';
import { DeviceModelService } from '../device-model.service';

const row = {
  id: 'dm-1',
  manufacturerId: 'mfr-1',
  manufacturer: { id: 'mfr-1', name: 'Dell' },
  model: 'PowerEdge R760',
  slug: 'dell-poweredge-r760',
  formFactor: '2U',
  description: null,
  isFullDepth: true,
  heightU: 2,
  maxPowerW: 1400,
  airflow: null,
  _count: { devices: 4 },
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
};
const { manufacturerId: _manufacturerId, _count: _rowCount, ...shared } = row;
const response = { ...shared, deviceCount: 4 };

function build() {
  const requirePermission = vi.fn();
  const deviceTelemetrySync = createDeviceTelemetrySyncMock();
  const service = new DeviceModelService({ requirePermission }, deviceTelemetrySync);
  return { service, requirePermission, deviceTelemetrySync };
}

describe('DeviceModelService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('list gates on device-model:read and presents the nested manufacturer and device count', async () => {
    const { service, requirePermission } = build();
    const meta = { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 };
    vi.spyOn(DeviceModelRecord, 'listPaginated').mockResolvedValue({ data: [DeviceModelRecord.fromRow(row)], meta });

    await expect(service.list({ page: 1 })).resolves.toEqual({ data: [response], meta });
    expect(requirePermission).toHaveBeenCalledWith('device-model', 'read');
  });

  it('findById adds the per-role device counts', async () => {
    const { service } = build();
    const devicesByRole = [{ role: DeviceRole.Switch, count: 4 }];
    vi.spyOn(DeviceModelRecord, 'findByIdOrThrow').mockResolvedValue(DeviceModelRecord.fromRow(row));
    vi.spyOn(DeviceModelRecord, 'devicesByRole').mockResolvedValue(devicesByRole);

    await expect(service.findById('dm-1')).resolves.toEqual({ ...response, devicesByRole });
  });

  it.each([
    ['create', 'create', (service: DeviceModelService) => service.create({ manufacturerId: 'mfr-1', model: 'X' })],
    ['update', 'update', (service: DeviceModelService) => service.update('dm-1', { model: 'X' })],
    ['delete', 'delete', (service: DeviceModelService) => service.delete('dm-1')],
  ] as const)('%s stops at the device-model:%s gate', async (_name, action, call) => {
    const { service, requirePermission } = build();
    requirePermission.mockImplementation(() => {
      throw new ForbiddenException();
    });
    const writes = [
      vi.spyOn(DeviceModelRecord, 'createOne'),
      vi.spyOn(DeviceModelRecord, 'updateById'),
      vi.spyOn(DeviceModelRecord, 'deleteById'),
    ];

    await expect(call(service)).rejects.toThrow(ForbiddenException);
    expect(requirePermission).toHaveBeenCalledWith('device-model', action);
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  });

  it('refreshes the device data of every device using an updated model', async () => {
    const { service, deviceTelemetrySync } = build();
    vi.spyOn(DeviceModelRecord, 'updateById').mockResolvedValue(DeviceModelRecord.fromRow(row));

    await service.update('dm-1', { model: 'R770' });

    expect(deviceTelemetrySync.markModelDirty).toHaveBeenCalledExactlyOnceWith('dm-1');
  });

  it('deletes a model through the sync so its devices are read first and refreshed after', async () => {
    const { service, deviceTelemetrySync } = build();
    const deleteById = vi.spyOn(DeviceModelRecord, 'deleteById').mockResolvedValue(DeviceModelRecord.fromRow(row));

    await service.delete('dm-1');

    expect(deviceTelemetrySync.deleteModel).toHaveBeenCalledExactlyOnceWith('dm-1', expect.any(Function));
    expect(deleteById).toHaveBeenCalledWith('dm-1');
  });
});
