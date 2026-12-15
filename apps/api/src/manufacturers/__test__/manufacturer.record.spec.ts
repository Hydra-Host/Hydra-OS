import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ManufacturerRecord } from '../manufacturer.record';

describe('ManufacturerRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };
  const deviceModelDelegate = { count: vi.fn() };

  const row = {
    id: 'm-1',
    name: 'Dell',
    slug: 'dell',
    description: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ manufacturer: mockDelegate, deviceModel: deviceModelDelegate }, () => ({
      organizationId: 'org-1',
      system: true,
    }));
  });

  afterEach(() => vi.clearAllMocks());

  it('lists with the default sort and page size and no contact data', async () => {
    mockDelegate.findMany.mockResolvedValue([row]);
    mockDelegate.count.mockResolvedValue(1);

    const result = await ManufacturerRecord.listPaginated({});

    expect(mockDelegate.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: {}, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 0, take: 50 }),
    );
    expect(mockDelegate.findMany.mock.calls[0][0].include).toBeUndefined();
    expect(result.data[0].data).toEqual(row);
    expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
  });

  it('finds by id without the vendor contacts, or throws', async () => {
    mockDelegate.findFirst.mockResolvedValueOnce(row);

    const found = await ManufacturerRecord.findByIdOrThrow('m-1');

    expect(found.data.id).toBe('m-1');
    expect(mockDelegate.findFirst).toHaveBeenCalledWith({ where: { id: 'm-1' } });

    mockDelegate.findFirst.mockResolvedValueOnce(null);
    await expect(ManufacturerRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
  });

  it('derives the slug from the name when none is given', async () => {
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.create.mockResolvedValue(row);

    await ManufacturerRecord.createOne({ name: 'Super Micro' });

    expect(mockDelegate.create).toHaveBeenCalledWith({
      data: { name: 'Super Micro', slug: 'super-micro', description: undefined },
    });
  });

  it('rejects a name that slugifies to nothing and a duplicate name or slug', async () => {
    await expect(ManufacturerRecord.createOne({ name: '***' })).rejects.toThrow(BadRequestException);

    mockDelegate.findFirst.mockResolvedValue({ id: 'other' });
    await expect(ManufacturerRecord.createOne({ name: 'Dell' })).rejects.toThrow(ConflictException);
    expect(mockDelegate.findFirst).toHaveBeenCalledWith({ where: { name: { equals: 'Dell', mode: 'insensitive' } } });
    expect(mockDelegate.create).not.toHaveBeenCalled();
  });

  it('maps a unique-index race on create or update to 409', async () => {
    const violation = new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'test' });
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.findUnique.mockResolvedValue(row);
    mockDelegate.create.mockRejectedValue(violation);
    mockDelegate.update.mockRejectedValue(violation);

    await expect(ManufacturerRecord.createOne({ name: 'Dell' })).rejects.toThrow(ConflictException);
    await expect(ManufacturerRecord.updateById('m-1', { name: 'Dell' })).rejects.toThrow(ConflictException);
  });

  it('re-derives the slug on rename, keeps an explicit one, and clears it on null', async () => {
    mockDelegate.findUnique.mockResolvedValue(row);
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.update.mockResolvedValue(row);

    await ManufacturerRecord.updateById('m-1', { name: 'Dell Technologies' });
    await ManufacturerRecord.updateById('m-1', { name: 'Dell Technologies', slug: 'dell' });
    await ManufacturerRecord.updateById('m-1', { slug: null });

    expect(mockDelegate.update.mock.calls.map((call) => call[0].data)).toEqual([
      { name: 'Dell Technologies', slug: 'dell-technologies' },
      { name: 'Dell Technologies', slug: 'dell' },
      { slug: null },
    ]);
  });

  it('404s on update and delete of a missing manufacturer', async () => {
    mockDelegate.findUnique.mockResolvedValue(null);

    await expect(ManufacturerRecord.updateById('missing', { name: 'x' })).rejects.toThrow(NotFoundException);
    await expect(ManufacturerRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
    expect(mockDelegate.delete).not.toHaveBeenCalled();
  });

  it('refuses to delete a manufacturer that still has device models', async () => {
    mockDelegate.findUnique.mockResolvedValue(row);
    deviceModelDelegate.count.mockResolvedValue(2);

    await expect(ManufacturerRecord.deleteById('m-1')).rejects.toThrow(ConflictException);
    expect(deviceModelDelegate.count).toHaveBeenCalledWith({ where: { manufacturerId: 'm-1' } });
    expect(mockDelegate.delete).not.toHaveBeenCalled();
  });

  it('deletes a manufacturer without device models', async () => {
    mockDelegate.findUnique.mockResolvedValue(row);
    deviceModelDelegate.count.mockResolvedValue(0);

    await ManufacturerRecord.deleteById('m-1');

    expect(mockDelegate.delete).toHaveBeenCalledWith({ where: { id: 'm-1' } });
  });
});
