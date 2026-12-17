import { ForbiddenException } from '@nestjs/common';
import { ManufacturerRecord } from '@repo/global-catalogs';
import type { ContextService } from 'src/common/context/context.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ManufacturersService } from '../manufacturers.service';

const row = {
  id: 'm-1',
  name: 'Dell',
  slug: 'dell',
  description: 'Servers',
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
};
const meta = { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 };

function build() {
  const requirePermission = vi.fn();
  const groupBy = vi.fn().mockResolvedValue([{ manufacturerId: 'm-1', _count: { _all: 3 } }]);
  const service = new ManufacturersService(
    { requirePermission } as unknown as ContextService,
    { deviceModel: { groupBy } } as unknown as PrismaClient,
  );
  return { service, requirePermission, groupBy };
}

describe('ManufacturersService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('list gates on manufacturer:read and joins device model counts by manufacturer id', async () => {
    const { service, requirePermission, groupBy } = build();
    const record = ManufacturerRecord.fromRow(row);
    vi.spyOn(ManufacturerRecord, 'listPaginated').mockResolvedValue({ data: [record], meta });

    const result = await service.list({ page: 1 });

    expect(requirePermission).toHaveBeenCalledWith('manufacturer', 'read');
    expect(groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: { manufacturerId: { in: ['m-1'] } } }));
    expect(result.meta).toEqual(meta);
    expect(result.data).toEqual([{ ...row, deviceModelCount: 3 }]);
  });

  it('findById returns the manufacturer with its device model count and no vendor contacts', async () => {
    const { service, requirePermission } = build();
    vi.spyOn(ManufacturerRecord, 'findByIdOrThrow').mockResolvedValue(ManufacturerRecord.fromRow(row));

    await expect(service.findById('m-1')).resolves.toEqual({ ...row, deviceModelCount: 3 });
    expect(requirePermission).toHaveBeenCalledWith('manufacturer', 'read');
  });

  it('writes stop at the permission gate before touching the record', async () => {
    const { service, requirePermission } = build();
    requirePermission.mockImplementation(() => {
      throw new ForbiddenException();
    });
    const createOne = vi.spyOn(ManufacturerRecord, 'createOne');

    await expect(service.create({ name: 'Dell' })).rejects.toThrow(ForbiddenException);
    expect(requirePermission).toHaveBeenCalledWith('manufacturer', 'create');
    expect(createOne).not.toHaveBeenCalled();
  });

  it('create reports the device models that already carry the new name', async () => {
    const { service, groupBy } = build();
    vi.spyOn(ManufacturerRecord, 'createOne').mockResolvedValue(ManufacturerRecord.fromRow(row));

    const created = await service.create({ name: 'Dell' });

    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(created.deviceModelCount).toBe(3);
  });

  it('update stops at the manufacturer:update gate before touching the record', async () => {
    const { service, requirePermission } = build();
    requirePermission.mockImplementation(() => {
      throw new ForbiddenException();
    });
    const updateById = vi.spyOn(ManufacturerRecord, 'updateById');

    await expect(service.update('m-1', { name: 'Dell' })).rejects.toThrow(ForbiddenException);
    expect(requirePermission).toHaveBeenCalledWith('manufacturer', 'update');
    expect(updateById).not.toHaveBeenCalled();
  });

  it('update delegates to the record and reports the device models carrying the name', async () => {
    const { service, groupBy } = build();
    const updateById = vi.spyOn(ManufacturerRecord, 'updateById').mockResolvedValue(ManufacturerRecord.fromRow(row));

    const updated = await service.update('m-1', { name: 'Dell' });

    expect(updateById).toHaveBeenCalledWith('m-1', { name: 'Dell' });
    expect(groupBy).toHaveBeenCalledTimes(1);
    expect(updated).toEqual({ ...row, deviceModelCount: 3 });
  });

  it('delete gates on manufacturer:delete and delegates to the record', async () => {
    const { service, requirePermission } = build();
    const deleteById = vi.spyOn(ManufacturerRecord, 'deleteById').mockResolvedValue(ManufacturerRecord.fromRow(row));

    await service.delete('m-1');

    expect(requirePermission).toHaveBeenCalledWith('manufacturer', 'delete');
    expect(deleteById).toHaveBeenCalledWith('m-1');
  });
});
