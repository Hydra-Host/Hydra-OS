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
  const mockDeviceModel = { count: vi.fn() };

  const fullManufacturer = {
    id: 'm-1',
    name: 'NVIDIA',
    slug: 'nvidia',
    description: null as string | null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ manufacturer: mockDelegate, deviceModel: mockDeviceModel }, null);
  });

  afterEach(() => vi.clearAllMocks());

  describe('listPaginated', () => {
    it('lists with the default sort and page size and no contact data', async () => {
      mockDelegate.findMany.mockResolvedValue([fullManufacturer]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await ManufacturerRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {}, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 0, take: 50 }),
      );
      expect(mockDelegate.findMany.mock.calls[0]?.[0].include).toBeUndefined();
      expect(result.data[0]?.data).toEqual(fullManufacturer);
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('searches name, slug and description and pages from the requested offset', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(45);

      const result = await ManufacturerRecord.listPaginated({ page: 3, pageSize: 20, search: 'nvid' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              {
                OR: [
                  { name: { contains: 'nvid', mode: 'insensitive' } },
                  { slug: { contains: 'nvid', mode: 'insensitive' } },
                  { description: { contains: 'nvid', mode: 'insensitive' } },
                ],
              },
            ],
          },
          skip: 40,
          take: 20,
        }),
      );
      expect(result.meta).toEqual({ page: 3, pageSize: 20, totalItems: 45, totalPages: 3 });
    });
  });

  describe('findByIdOrThrow', () => {
    it('returns a record when found', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);

      const found = await ManufacturerRecord.findByIdOrThrow('m-1');

      expect(mockDelegate.findUnique).toHaveBeenCalledWith({ where: { id: 'm-1' } });
      expect(found.data.id).toBe('m-1');
    });

    it('throws NotFoundException when missing', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);
      await expect(ManufacturerRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('createOne', () => {
    it('auto-derives a slug and creates the row', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue({
        ...fullManufacturer,
        name: 'Super Micro',
        slug: 'super-micro',
      });

      const result = await ManufacturerRecord.createOne({ name: 'Super Micro' });

      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: { name: 'Super Micro', slug: 'super-micro', description: undefined },
      });
      expect(result.data.slug).toBe('super-micro');
    });

    it('maps a unique-index race to 409 instead of a 500', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'test' }),
      );

      await expect(ManufacturerRecord.createOne({ name: 'NVIDIA' })).rejects.toThrow(ConflictException);
    });

    it('rejects a name that slugifies to nothing before any lookup', async () => {
      await expect(ManufacturerRecord.createOne({ name: '***' })).rejects.toThrow(BadRequestException);
      expect(mockDelegate.findFirst).not.toHaveBeenCalled();
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('honors an explicit slug over the derived one', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue({ ...fullManufacturer, slug: 'custom-slug' });

      await ManufacturerRecord.createOne({ name: 'NVIDIA', slug: 'custom-slug' });

      expect(mockDelegate.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ slug: 'custom-slug' }) }),
      );
    });

    it('rejects a duplicate name before writing', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullManufacturer);

      await expect(ManufacturerRecord.createOne({ name: 'NVIDIA' })).rejects.toThrow(ConflictException);
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('rejects a duplicate slug before writing', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(fullManufacturer);

      await expect(ManufacturerRecord.createOne({ name: 'NVIDIA 2', slug: 'nvidia' })).rejects.toThrow(
        ConflictException,
      );
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('falls back to a derived slug when the explicit slug is an empty string', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue({
        ...fullManufacturer,
        name: 'Super Micro',
        slug: 'super-micro',
      });

      await ManufacturerRecord.createOne({ name: 'Super Micro', slug: '' });

      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: { name: 'Super Micro', slug: 'super-micro', description: undefined },
      });
    });
  });

  describe('findByName', () => {
    it('matches the name case-insensitively', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullManufacturer);

      const found = await ManufacturerRecord.findByName('nvidia');

      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { name: { equals: 'nvidia', mode: 'insensitive' } },
      });
      expect(found?.data.id).toBe('m-1');
    });

    it('returns null when no manufacturer has the name', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(ManufacturerRecord.findByName('Unknown')).resolves.toBeNull();
    });
  });

  describe('createOrFindByName', () => {
    it('creates the manufacturer when the name is free', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue({ ...fullManufacturer, name: 'Generic', slug: 'generic' });

      const { record, created } = await ManufacturerRecord.createOrFindByName('Generic');

      expect(created).toBe(true);
      expect(record.data.name).toBe('Generic');
      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: { name: 'Generic', slug: 'generic', description: undefined },
      });
    });

    it('returns the concurrent winner when the create loses the unique race', async () => {
      mockDelegate.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(fullManufacturer);
      mockDelegate.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'test' }),
      );

      const { record, created } = await ManufacturerRecord.createOrFindByName('NVIDIA');

      expect(created).toBe(false);
      expect(record.data.id).toBe('m-1');
    });

    it('rethrows the conflict when the name is free but its slug is taken', async () => {
      mockDelegate.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(fullManufacturer)
        .mockResolvedValueOnce(null);

      await expect(ManufacturerRecord.createOrFindByName('Nvidia!')).rejects.toThrow(ConflictException);
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });
  });

  describe('updateById', () => {
    it('writes only provided fields and re-reads the counts', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDelegate.update.mockResolvedValue({ ...fullManufacturer, description: 'Updated' });

      const result = await ManufacturerRecord.updateById('m-1', { description: 'Updated' });

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'm-1' },
        data: { description: 'Updated' },
      });
      expect(result.data.description).toBe('Updated');
    });

    it('re-derives the slug when the name changes without an explicit slug', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockResolvedValue({ ...fullManufacturer, name: 'AMD Inc', slug: 'amd-inc' });

      await ManufacturerRecord.updateById('m-1', { name: 'AMD Inc' });

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'm-1' },
        data: { name: 'AMD Inc', slug: 'amd-inc' },
      });
    });

    it('honors an explicit slug even when the name also changes', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockResolvedValue({ ...fullManufacturer, name: 'AMD Inc', slug: 'amd' });

      await ManufacturerRecord.updateById('m-1', { name: 'AMD Inc', slug: 'amd' });

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'm-1' },
        data: { name: 'AMD Inc', slug: 'amd' },
      });
    });

    it('maps a unique-index race on update to 409 instead of a 500', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'test' }),
      );

      await expect(ManufacturerRecord.updateById('m-1', { name: 'Dell' })).rejects.toThrow(ConflictException);
    });

    it('404s when the manufacturer does not exist', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);

      await expect(ManufacturerRecord.updateById('missing', { name: 'X' })).rejects.toThrow(NotFoundException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('rejects a rename that collides with another manufacturer', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDelegate.findFirst.mockResolvedValueOnce({ ...fullManufacturer, id: 'other-id' });

      await expect(ManufacturerRecord.updateById('m-1', { name: 'Taken' })).rejects.toThrow(ConflictException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('rejects a rename whose derived slug collides with another manufacturer', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDelegate.findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ ...fullManufacturer, id: 'other-id', slug: 'amd-inc' });

      await expect(ManufacturerRecord.updateById('m-1', { name: 'AMD Inc' })).rejects.toThrow(ConflictException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('clears the slug when explicitly set to null, skipping the uniqueness check', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDelegate.update.mockResolvedValue({ ...fullManufacturer, slug: null });

      const result = await ManufacturerRecord.updateById('m-1', { slug: null });

      expect(mockDelegate.findFirst).not.toHaveBeenCalled();
      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'm-1' },
        data: { slug: null },
      });
      expect(result.data.slug).toBeNull();
    });

    it('treats an empty-string slug like an omitted one, leaving the existing slug untouched', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDelegate.update.mockResolvedValue({ ...fullManufacturer, description: 'Updated' });

      await ManufacturerRecord.updateById('m-1', { slug: '', description: 'Updated' });

      expect(mockDelegate.findFirst).not.toHaveBeenCalled();
      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'm-1' },
        data: { description: 'Updated' },
      });
    });
  });

  describe('deleteById', () => {
    it('hard-deletes a manufacturer with no device models', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDeviceModel.count.mockResolvedValue(0);
      mockDelegate.delete.mockResolvedValue(fullManufacturer);

      const result = await ManufacturerRecord.deleteById('m-1');

      expect(mockDeviceModel.count).toHaveBeenCalledWith({ where: { manufacturerId: 'm-1' } });
      expect(mockDelegate.delete).toHaveBeenCalledWith({ where: { id: 'm-1' } });
      expect(result.data.name).toBe('NVIDIA');
    });

    it('409s while device models still reference the manufacturer', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullManufacturer);
      mockDeviceModel.count.mockResolvedValue(2);

      await expect(ManufacturerRecord.deleteById('m-1')).rejects.toThrow(ConflictException);
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });

    it('404s when the manufacturer does not exist', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);

      await expect(ManufacturerRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });
  });
});
