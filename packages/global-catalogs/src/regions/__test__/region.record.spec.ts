import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RegionRecord } from '../region.record';

const row = {
  id: '11111111-1111-1111-1111-111111111111',
  name: 'Europe',
  slug: 'europe',
  description: null,
  color: null,
  centroidLat: 50.1,
  centroidLng: 8.7,
  priority: 40,
  boundary: { type: 'MultiPolygon', coordinates: [] },
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-02T00:00:00.000Z'),
};

describe('RegionRecord', () => {
  const region = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };
  const zone = { count: vi.fn() };

  const duplicate = { ...row, id: 'other-region' };
  const uniqueViolation = () =>
    new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: 'test' });
  const createInput = {
    name: 'Asia Pacific',
    centroidLat: 1.3,
    centroidLng: 103.8,
    boundary: { type: 'MultiPolygon' as const, coordinates: [] },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ region, zone }, () => ({ organizationId: 'org-1', system: true }));
    vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn({ region, zone } as never));
  });

  afterEach(() => vi.restoreAllMocks());

  describe('listPaginated', () => {
    it('lists by priority then name with the default page size', async () => {
      region.findMany.mockResolvedValue([row]);
      region.count.mockResolvedValue(1);

      const result = await RegionRecord.listPaginated({ page: 1 });

      expect(region.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {},
          orderBy: [{ priority: 'asc' }, { name: 'asc' }, { id: 'asc' }],
          skip: 0,
          take: 50,
        }),
      );
      expect(result.data[0]?.data.id).toBe(row.id);
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('searches name and slug case-insensitively and pages from the requested offset', async () => {
      region.findMany.mockResolvedValue([]);
      region.count.mockResolvedValue(25);

      const result = await RegionRecord.listPaginated({ page: 2, pageSize: 10, search: 'eur' });

      expect(region.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              {
                OR: [
                  { name: { contains: 'eur', mode: 'insensitive' } },
                  { slug: { contains: 'eur', mode: 'insensitive' } },
                ],
              },
            ],
          },
          skip: 10,
          take: 10,
        }),
      );
      expect(region.count).toHaveBeenCalledWith({ where: expect.objectContaining({ AND: expect.any(Array) }) });
      expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
    });
  });

  describe('findByIdOrThrow', () => {
    it('returns the region', async () => {
      region.findUnique.mockResolvedValue(row);

      const found = await RegionRecord.findByIdOrThrow(row.id);

      expect(found.data.id).toBe(row.id);
    });

    it('404s for a missing region', async () => {
      region.findUnique.mockResolvedValue(null);

      await expect(RegionRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('createOne', () => {
    it('derives the slug from the name and defaults the priority', async () => {
      region.findFirst.mockResolvedValue(null);
      region.create.mockResolvedValue({ ...row, name: 'Asia Pacific', slug: 'asia-pacific', priority: 100 });

      const created = await RegionRecord.createOne(createInput);

      expect(region.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ name: 'Asia Pacific', slug: 'asia-pacific', priority: 100 }),
      });
      expect(created.data.slug).toBe('asia-pacific');
    });

    it('honors an explicit slug and falls back to the derived one for an empty slug', async () => {
      region.findFirst.mockResolvedValue(null);
      region.create.mockResolvedValue(row);

      await RegionRecord.createOne({ ...createInput, slug: 'apac' });
      await RegionRecord.createOne({ ...createInput, slug: '' });

      expect(region.create).toHaveBeenNthCalledWith(1, { data: expect.objectContaining({ slug: 'apac' }) });
      expect(region.create).toHaveBeenNthCalledWith(2, { data: expect.objectContaining({ slug: 'asia-pacific' }) });
    });

    it('refuses a duplicate name before writing', async () => {
      region.findFirst.mockResolvedValueOnce(duplicate);

      await expect(RegionRecord.createOne(createInput)).rejects.toThrow('A region with this name already exists');
      expect(region.create).not.toHaveBeenCalled();
    });

    it('refuses a duplicate slug before writing', async () => {
      region.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(duplicate);

      await expect(RegionRecord.createOne(createInput)).rejects.toThrow('A region with this slug already exists');
      expect(region.create).not.toHaveBeenCalled();
    });

    it('maps a unique-index race to a 409', async () => {
      region.findFirst.mockResolvedValue(null);
      region.create.mockRejectedValue(uniqueViolation());

      await expect(RegionRecord.createOne(createInput)).rejects.toThrow(ConflictException);
    });

    it('runs every query on the transaction client it is given', async () => {
      const tx = { region: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue(row) } };

      await RegionRecord.createOne(createInput, tx as never);

      expect(tx.region.findFirst).toHaveBeenCalledTimes(2);
      expect(tx.region.create).toHaveBeenCalledTimes(1);
      expect(region.findFirst).not.toHaveBeenCalled();
      expect(region.create).not.toHaveBeenCalled();
    });
  });

  describe('updateById', () => {
    beforeEach(() => {
      region.findUnique.mockResolvedValue(row);
      region.findFirst.mockResolvedValue(null);
      region.update.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
        ...row,
        ...data,
      }));
    });

    it('re-derives the slug when the name changes without a slug', async () => {
      await RegionRecord.updateById(row.id, { name: 'Asia Pacific' });

      expect(region.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: row.id }, data: { name: 'Asia Pacific', slug: 'asia-pacific' } }),
      );
    });

    it('re-derives the slug from the new name when the slug is null or empty', async () => {
      await RegionRecord.updateById(row.id, { name: 'Asia Pacific', slug: null });
      await RegionRecord.updateById(row.id, { name: 'Oceania', slug: '' });

      expect(region.update).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ data: { name: 'Asia Pacific', slug: 'asia-pacific' } }),
      );
      expect(region.update).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ data: { name: 'Oceania', slug: 'oceania' } }),
      );
    });

    it('re-derives the slug from the current name when only a null slug is sent', async () => {
      await RegionRecord.updateById(row.id, { slug: null });

      expect(region.update).toHaveBeenCalledWith(expect.objectContaining({ data: { slug: 'europe' } }));
    });

    it('keeps an explicit slug when the name also changes', async () => {
      await RegionRecord.updateById(row.id, { name: 'Asia Pacific', slug: 'apac' });

      expect(region.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { name: 'Asia Pacific', slug: 'apac' } }),
      );
    });

    it('writes only the given fields and skips both uniqueness checks', async () => {
      await RegionRecord.updateById(row.id, { priority: 10, color: null });

      expect(region.findFirst).not.toHaveBeenCalled();
      expect(region.update).toHaveBeenCalledWith(expect.objectContaining({ data: { priority: 10, color: null } }));
    });

    it('excludes the region itself from the name and slug checks', async () => {
      await RegionRecord.updateById(row.id, { name: 'Asia Pacific' });

      expect(region.findFirst).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ where: expect.objectContaining({ id: { not: row.id } }) }),
      );
      expect(region.findFirst).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ where: { slug: 'asia-pacific', id: { not: row.id } } }),
      );
    });

    it('refuses a rename onto another region and writes nothing', async () => {
      region.findFirst.mockResolvedValueOnce(duplicate);

      await expect(RegionRecord.updateById(row.id, { name: 'Taken' })).rejects.toThrow(ConflictException);
      expect(region.update).not.toHaveBeenCalled();
    });

    it('404s for a missing region', async () => {
      region.findUnique.mockResolvedValue(null);

      await expect(RegionRecord.updateById('missing', { name: 'X' })).rejects.toThrow(NotFoundException);
      expect(region.update).not.toHaveBeenCalled();
    });

    it('maps a unique-index race on save to a 409', async () => {
      region.update.mockRejectedValue(uniqueViolation());

      await expect(RegionRecord.updateById(row.id, { name: 'Asia Pacific' })).rejects.toThrow(ConflictException);
    });

    it('reads, checks and saves on the transaction client it is given', async () => {
      const tx = {
        region: {
          findUnique: vi.fn().mockResolvedValue(row),
          findFirst: vi.fn().mockResolvedValue(null),
          update: vi.fn().mockResolvedValue(row),
        },
      };

      await RegionRecord.updateById(row.id, { name: 'Asia Pacific' }, tx as never);

      expect(tx.region.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.region.findFirst).toHaveBeenCalled();
      expect(tx.region.update).toHaveBeenCalledTimes(1);
      expect(region.findUnique).not.toHaveBeenCalled();
      expect(region.findFirst).not.toHaveBeenCalled();
      expect(region.update).not.toHaveBeenCalled();
    });
  });

  describe('deleteById', () => {
    beforeEach(() => {
      region.findUnique.mockResolvedValue(row);
    });

    it('deletes a region that no zone references, on the transaction client', async () => {
      zone.count.mockResolvedValue(0);
      region.delete.mockResolvedValue(row);

      const deleted = await RegionRecord.deleteById(row.id);

      expect(zone.count).toHaveBeenCalledWith({ where: { regionId: row.id, deletedAt: null } });
      expect(region.delete).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: row.id }) }),
      );
      expect(deleted.data.id).toBe(row.id);
    });

    it('reads, counts and deletes on the transaction client of ActiveRecordRegistry.transaction', async () => {
      const tx = {
        region: {
          findUnique: vi.fn().mockResolvedValue(row),
          delete: vi.fn().mockResolvedValue(row),
        },
        zone: { count: vi.fn().mockResolvedValue(0) },
      };
      vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn(tx as never));

      await RegionRecord.deleteById(row.id);

      expect(tx.region.findUnique).toHaveBeenCalledTimes(1);
      expect(tx.zone.count).toHaveBeenCalledTimes(1);
      expect(tx.region.delete).toHaveBeenCalledTimes(1);
      expect(region.findUnique).not.toHaveBeenCalled();
      expect(zone.count).not.toHaveBeenCalled();
      expect(region.delete).not.toHaveBeenCalled();
    });

    it('deletes a region whose stored boundary is corrupt', async () => {
      region.findUnique.mockResolvedValue({ ...row, boundary: 'garbage' });
      zone.count.mockResolvedValue(0);

      await expect(RegionRecord.deleteById(row.id)).resolves.toBeDefined();
      expect(region.delete).toHaveBeenCalled();
    });

    it('still 409s for a region with a corrupt boundary while zones reference it', async () => {
      region.findUnique.mockResolvedValue({ ...row, boundary: 'garbage' });
      zone.count.mockResolvedValue(1);

      await expect(RegionRecord.deleteById(row.id)).rejects.toThrow(ConflictException);
      expect(region.delete).not.toHaveBeenCalled();
    });

    it('409s while zones still reference the region and deletes nothing', async () => {
      zone.count.mockResolvedValue(2);

      await expect(RegionRecord.deleteById(row.id)).rejects.toThrow(
        'Cannot delete region: 2 zone(s) still reference it',
      );
      expect(region.delete).not.toHaveBeenCalled();
    });

    it('404s for a missing region without counting zones', async () => {
      region.findUnique.mockResolvedValue(null);

      await expect(RegionRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
      expect(zone.count).not.toHaveBeenCalled();
    });
  });
});
