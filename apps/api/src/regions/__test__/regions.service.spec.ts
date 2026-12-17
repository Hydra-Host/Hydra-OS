import { ForbiddenException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import type { GeoJsonMultiPolygon } from '@repo/api-client';
import { RegionRecord } from '@repo/global-catalogs';
import type { ContextService } from 'src/common/context/context.service';
import type { LoggerService } from 'src/logger/logger.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { ZoneRecord } from 'src/zones/zone.record';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RegionAssignmentService } from '../region-assignment.service';
import { RegionsService } from '../regions.service';

const boundary: GeoJsonMultiPolygon = {
  type: 'MultiPolygon',
  coordinates: [
    [
      [
        [-125, 24],
        [-66, 24],
        [-66, 49],
        [-125, 49],
        [-125, 24],
      ],
    ],
  ],
};

const row = {
  id: 'r-1',
  name: 'North America',
  slug: 'north-america',
  description: null,
  color: '#3b82f6',
  centroidLat: 40,
  centroidLng: -100,
  priority: 100,
  boundary,
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
};
const meta = { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 };

function build(options: { operator?: boolean; regionCount?: number } = {}) {
  const requireInstanceOperator = vi.fn(() => {
    if (options.operator === false) throw new ForbiddenException('operator only');
  });
  const prisma = {
    region: { count: vi.fn().mockResolvedValue(options.regionCount ?? 0), upsert: vi.fn().mockResolvedValue({}) },
    $transaction: vi.fn((operations: Promise<unknown>[]) => Promise.all(operations)),
  };
  const recomputeAllZones = vi.fn().mockResolvedValue({ total: 0, assigned: 0, unassigned: 0 });
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new RegionsService(
    prisma as unknown as PrismaClient,
    {
      requireInstanceOperator,
      buildAuditPayload: () => ({ triggeredBy: 'u-1', triggeredByEmail: 'a@b.c' }),
    } as unknown as ContextService,
    { recomputeAllZones } as unknown as RegionAssignmentService,
    logger as unknown as LoggerService,
  );
  return { service, prisma, requireInstanceOperator, recomputeAllZones, logger };
}

describe('RegionsService', () => {
  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
    vi.restoreAllMocks();
  });

  it('lists without gating and joins tenant-visible zone counts', async () => {
    const { service, requireInstanceOperator } = build();
    vi.spyOn(RegionRecord, 'listPaginated').mockResolvedValue({ data: [RegionRecord.fromRow(row)], meta });
    const countByRegionIds = vi.spyOn(ZoneRecord, 'countByRegionIds').mockResolvedValue(new Map([['r-1', 4]]));

    const result = await service.list({ page: 1 });

    expect(requireInstanceOperator).not.toHaveBeenCalled();
    expect(countByRegionIds).toHaveBeenCalledWith(['r-1']);
    expect(result.meta).toEqual(meta);
    expect(result.data).toEqual([{ ...row, zoneCount: 4 }]);
  });

  it('returns an empty boundary and logs when the stored geometry is invalid', async () => {
    const { service, logger } = build();
    vi.spyOn(RegionRecord, 'findByIdOrThrow').mockResolvedValue(RegionRecord.fromRow({ ...row, boundary: { bad: 1 } }));
    vi.spyOn(ZoneRecord, 'countByRegionIds').mockResolvedValue(new Map());

    const result = await service.findById('r-1');

    expect(result.boundary).toEqual({ type: 'MultiPolygon', coordinates: [] });
    expect(result.zoneCount).toBe(0);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('north-america'));
  });

  it('stops writes at the operator gate before touching the record', async () => {
    const { service } = build({ operator: false });
    const createOne = vi.spyOn(RegionRecord, 'createOne');
    const deleteById = vi.spyOn(RegionRecord, 'deleteById');

    await expect(service.create({ name: 'x', centroidLat: 0, centroidLng: 0, boundary })).rejects.toThrow(
      ForbiddenException,
    );
    await expect(service.delete('r-1')).rejects.toThrow(ForbiddenException);

    expect(createOne).not.toHaveBeenCalled();
    expect(deleteById).not.toHaveBeenCalled();
  });

  it('creates inside one transaction and recomputes zone assignment with it', async () => {
    const { service, recomputeAllZones } = build();
    const tx = { marker: 'tx' };
    vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn(tx as never));
    const createOne = vi.spyOn(RegionRecord, 'createOne').mockResolvedValue(RegionRecord.fromRow(row));
    vi.spyOn(ZoneRecord, 'countByRegionIds').mockResolvedValue(new Map([['r-1', 3]]));

    const result = await service.create({ name: 'North America', centroidLat: 40, centroidLng: -100, boundary });

    expect(createOne).toHaveBeenCalledWith(expect.objectContaining({ name: 'North America' }), tx);
    expect(recomputeAllZones).toHaveBeenCalledWith(tx);
    expect(result.zoneCount).toBe(3);
  });

  it('recomputes on a geometry change but not on a description-only update', async () => {
    const { service, recomputeAllZones } = build();
    vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn({} as never));
    vi.spyOn(RegionRecord, 'updateById').mockResolvedValue(RegionRecord.fromRow(row));
    vi.spyOn(ZoneRecord, 'countByRegionIds').mockResolvedValue(new Map());

    await service.update('r-1', { description: 'Canada, US and Mexico' });
    expect(recomputeAllZones).not.toHaveBeenCalled();

    await service.update('r-1', { priority: 50 });
    expect(recomputeAllZones).toHaveBeenCalledTimes(1);
  });

  describe('seedRegionsIfEmpty', () => {
    it('preserves an existing database-backed catalog', async () => {
      const { service, prisma } = build({ regionCount: 1 });

      await expect(service.seedRegionsIfEmpty()).resolves.toBe(0);

      expect(prisma.region.upsert).not.toHaveBeenCalled();
    });

    it('seeds the checked-in defaults atomically when the catalog is empty', async () => {
      const { service, prisma } = build({ regionCount: 0 });

      await expect(service.seedRegionsIfEmpty()).resolves.toBe(8);

      expect(prisma.region.upsert).toHaveBeenCalledTimes(8);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });
  });
});
