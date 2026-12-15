import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import type { GeoJsonMultiPolygon } from '@repo/api-client';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RegionRecord } from '../region.record';

const boundary: GeoJsonMultiPolygon = { type: 'MultiPolygon', coordinates: [] };

const row = {
  id: 'r-1',
  name: 'North America',
  slug: 'north-america',
  description: null,
  color: null,
  centroidLat: 40,
  centroidLng: -100,
  priority: 100,
  boundary,
  createdAt: new Date(),
  updatedAt: new Date(),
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

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ region, zone }, () => ({ organizationId: 'org-1', system: true }));
    vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn({ region, zone } as never));
  });

  afterEach(() => vi.restoreAllMocks());

  it('lists by priority then name, searching name and slug', async () => {
    region.findMany.mockResolvedValue([row]);
    region.count.mockResolvedValue(1);

    const result = await RegionRecord.listPaginated({ page: 1, search: 'north' });

    expect(region.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          AND: [
            {
              OR: [
                { name: { contains: 'north', mode: 'insensitive' } },
                { slug: { contains: 'north', mode: 'insensitive' } },
              ],
            },
          ],
        },
        orderBy: [{ priority: 'asc' }, { name: 'asc' }, { id: 'asc' }],
        take: 50,
      }),
    );
    expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
  });

  it('throws NotFound for a missing id', async () => {
    region.findFirst.mockResolvedValue(null);

    await expect(RegionRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
  });

  it('creates with a derived slug, default priority and explicit fields only', async () => {
    region.findFirst.mockResolvedValue(null);
    region.create.mockResolvedValue(row);

    await RegionRecord.createOne({ name: 'North America', centroidLat: 40, centroidLng: -100, boundary });

    expect(region.create).toHaveBeenCalledWith({
      data: {
        name: 'North America',
        slug: 'north-america',
        description: null,
        color: null,
        centroidLat: 40,
        centroidLng: -100,
        priority: 100,
        boundary,
      },
    });
  });

  it('rejects a name that slugifies to nothing', async () => {
    await expect(RegionRecord.createOne({ name: '!!!', centroidLat: 0, centroidLng: 0, boundary })).rejects.toThrow(
      BadRequestException,
    );
    expect(region.create).not.toHaveBeenCalled();
  });

  it('rejects a duplicate name case-insensitively before writing', async () => {
    region.findFirst.mockResolvedValueOnce(row);

    await expect(
      RegionRecord.createOne({ name: 'north america', centroidLat: 0, centroidLng: 0, boundary }),
    ).rejects.toThrow(ConflictException);

    expect(region.findFirst).toHaveBeenCalledWith({
      where: { name: { equals: 'north america', mode: 'insensitive' } },
    });
    expect(region.create).not.toHaveBeenCalled();
  });

  it('maps a unique-index race on create to 409', async () => {
    region.findFirst.mockResolvedValue(null);
    region.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
    );

    await expect(RegionRecord.createOne({ name: 'X', centroidLat: 0, centroidLng: 0, boundary })).rejects.toThrow(
      ConflictException,
    );
  });

  it('re-derives the slug on rename and keeps it on a description-only update', async () => {
    region.findFirst.mockResolvedValueOnce(row).mockResolvedValue(null);
    region.update.mockResolvedValue({ ...row, name: 'Americas', slug: 'americas' });

    await RegionRecord.updateById('r-1', { name: 'Americas' });
    expect(region.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'Americas', slug: 'americas' }) }),
    );

    region.findFirst.mockResolvedValueOnce(row);
    region.update.mockClear();
    await RegionRecord.updateById('r-1', { description: 'Two continents' });
    expect(region.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.not.objectContaining({ slug: expect.anything() }) }),
    );
  });

  it('refuses to delete while live zones reference the region', async () => {
    region.findFirst.mockResolvedValue(row);
    zone.count.mockResolvedValue(2);

    await expect(RegionRecord.deleteById('r-1')).rejects.toThrow(ConflictException);

    expect(zone.count).toHaveBeenCalledWith({ where: { regionId: 'r-1', deletedAt: null } });
    expect(region.delete).not.toHaveBeenCalled();
  });

  it('hard-deletes when no zone references the region', async () => {
    region.findFirst.mockResolvedValue(row);
    zone.count.mockResolvedValue(0);

    await RegionRecord.deleteById('r-1');

    expect(region.delete).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r-1' } }));
  });
});
