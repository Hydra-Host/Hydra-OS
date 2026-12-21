import { ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { ColocationRecord, FacilityRecord } from '@repo/global-catalogs';
import type { ContextService } from 'src/common/context/context.service';
import type { LoggerService } from 'src/logger/logger.service';
import { ZoneRecord } from 'src/zones/zone.record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ColocationsService } from '../colocations.service';

const facilityRow = {
  id: 'f-1',
  name: 'Equinix',
  internalName: null,
  operator: null,
  website: null,
  notes: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
};
const colocationRow = {
  id: 'c-1',
  name: 'Building A',
  internalName: null,
  notes: null,
  facilityId: 'f-1',
  facility: { id: 'f-1', name: 'Equinix' },
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
  deletedAt: null,
};
const zoneRow = {
  id: 'z-1',
  name: 'phx-az1',
  uuidSuffix: 'z1',
  internalName: null,
  organizationId: 'org-1',
  colocationId: null,
  approvalState: 'APPROVED',
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
};
const meta = { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 };

function build(options: { operator?: boolean } = {}) {
  const requireInstanceOperator = vi.fn(() => {
    if (options.operator === false) throw new ForbiddenException('operator only');
  });
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new ColocationsService(
    {
      requireInstanceOperator,
      buildAuditPayload: () => ({ triggeredBy: 'u-1', triggeredByEmail: 'a@b.c' }),
    } as unknown as ContextService,
    logger as unknown as LoggerService,
  );
  return { service, requireInstanceOperator, logger };
}

describe('ColocationsService', () => {
  const zone = { findFirst: vi.fn(), update: vi.fn() };
  const colocation = { findUnique: vi.fn() };
  const tx = { zone, colocation, $executeRaw: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ zone, colocation }, () => ({
      organizationId: 'org-1',
      permissions: new Set(['zone:read', 'zone:update']),
    }));
    vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn(tx as never));
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
    vi.restoreAllMocks();
  });

  it('lists after checking the facility exists and joins tenant-visible zone counts in one call', async () => {
    const { service, requireInstanceOperator } = build();
    const findFacility = vi
      .spyOn(FacilityRecord, 'findByIdOrThrow')
      .mockResolvedValue(FacilityRecord.fromRow(facilityRow));
    vi.spyOn(ColocationRecord, 'listPaginatedByFacility').mockResolvedValue({
      data: [ColocationRecord.fromRow(colocationRow)],
      meta,
    });
    vi.spyOn(ColocationRecord, 'contactCounts').mockResolvedValue(new Map([['c-1', 2]]));
    const countByColocationIds = vi.spyOn(ZoneRecord, 'countByColocationIds').mockResolvedValue(new Map([['c-1', 4]]));

    const result = await service.list('f-1', { page: 1 });

    expect(requireInstanceOperator).not.toHaveBeenCalled();
    expect(findFacility).toHaveBeenCalledWith('f-1');
    expect(countByColocationIds).toHaveBeenCalledTimes(1);
    expect(countByColocationIds).toHaveBeenCalledWith(['c-1']);
    expect(result.data).toEqual([
      {
        id: 'c-1',
        name: 'Building A',
        notes: null,
        facility: { id: 'f-1', name: 'Equinix' },
        zoneCount: 4,
        contactCount: 2,
        createdAt: colocationRow.createdAt,
        updatedAt: colocationRow.updatedAt,
      },
    ]);
  });

  it('404s the list when the facility is missing', async () => {
    const { service } = build();
    vi.spyOn(FacilityRecord, 'findByIdOrThrow').mockRejectedValue(new NotFoundException('Facility not found'));
    vi.spyOn(ColocationRecord, 'listPaginatedByFacility').mockResolvedValue({ data: [], meta });

    await expect(service.list('missing', { page: 1 })).rejects.toThrow(NotFoundException);
  });

  it('stops writes at the operator gate before touching any record', async () => {
    const { service } = build({ operator: false });
    const createInFacility = vi.spyOn(ColocationRecord, 'createInFacility');
    const deleteGuarded = vi.spyOn(ColocationRecord, 'deleteGuarded');
    const findZone = vi.spyOn(ZoneRecord, 'findActiveById');

    await expect(service.create('f-1', { name: 'x' })).rejects.toThrow(ForbiddenException);
    await expect(service.delete('f-1', 'c-1')).rejects.toThrow(ForbiddenException);
    await expect(service.attachZone('f-1', 'c-1', { zoneId: 'z-1' })).rejects.toThrow(ForbiddenException);
    await expect(service.detachZone('f-1', 'c-1', 'z-1')).rejects.toThrow(ForbiddenException);

    expect(createInFacility).not.toHaveBeenCalled();
    expect(deleteGuarded).not.toHaveBeenCalled();
    expect(findZone).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it('creates through the shared facility-locked create and reports no zones yet', async () => {
    const { service } = build();
    const createInFacility = vi
      .spyOn(ColocationRecord, 'createInFacility')
      .mockResolvedValue(ColocationRecord.fromRow(colocationRow));

    const created = await service.create('f-1', { name: 'Building A' });

    expect(createInFacility).toHaveBeenCalledWith('f-1', { name: 'Building A' });
    expect(created.zoneCount).toBe(0);
  });

  it('listZones scopes to the colocation and delegates to the zone record', async () => {
    const { service } = build();
    vi.spyOn(ColocationRecord, 'findInFacilityOrThrow').mockResolvedValue(ColocationRecord.fromRow(colocationRow));
    const page = { data: [], meta: { ...meta, totalItems: 0, totalPages: 0 } };
    const listZones = vi.spyOn(ZoneRecord, 'listPaginatedInColocation').mockResolvedValue(page);

    await expect(service.listZones('f-1', 'c-1', { page: 1 })).resolves.toBe(page);
    expect(listZones).toHaveBeenCalledWith('c-1', { page: 1 });
  });

  describe('attachZone', () => {
    beforeEach(() => {
      vi.spyOn(ColocationRecord, 'findInFacilityOrThrow').mockResolvedValue(ColocationRecord.fromRow(colocationRow));
    });

    it('locks the colocation before the zone, then moves a free zone', async () => {
      const { service, logger } = build();
      zone.findFirst.mockResolvedValue(zoneRow);
      zone.update.mockResolvedValue({ ...zoneRow, colocationId: 'c-1' });

      await service.attachZone('f-1', 'c-1', { zoneId: 'z-1' });

      expect(tx.$executeRaw.mock.calls.map((call) => call[1])).toEqual(['colocation-zones:c-1', 'zone-colocation:z-1']);
      expect(zone.findFirst).toHaveBeenCalledWith({ where: { id: 'z-1', deletedAt: null, organizationId: 'org-1' } });
      expect(zone.update).toHaveBeenCalledWith({
        where: { id: 'z-1', organizationId: 'org-1' },
        data: { colocationId: 'c-1' },
      });
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('Zone z-1 attached to colocation c-1'));
    });

    it('404s a zone the caller cannot see', async () => {
      const { service } = build();
      zone.findFirst.mockResolvedValue(null);

      await expect(service.attachZone('f-1', 'c-1', { zoneId: 'z-9' })).rejects.toThrow('Zone not found');
      expect(zone.update).not.toHaveBeenCalled();
    });

    it('is a no-op when the zone already sits in this colocation', async () => {
      const { service, logger } = build();
      zone.findFirst.mockResolvedValue({ ...zoneRow, colocationId: 'c-1' });

      await service.attachZone('f-1', 'c-1', { zoneId: 'z-1' });

      expect(colocation.findUnique).not.toHaveBeenCalled();
      expect(zone.update).not.toHaveBeenCalled();
      expect(logger.log).not.toHaveBeenCalled();
    });

    it('409s with the current owner, withholding a tombstoned facility', async () => {
      const { service } = build();
      zone.findFirst.mockResolvedValue({ ...zoneRow, colocationId: 'c-0' });
      colocation.findUnique.mockResolvedValue({
        id: 'c-0',
        name: 'Old Hall',
        facility: { id: 'f-0', name: 'Gone', deletedAt: new Date() },
      });

      const error = await service.attachZone('f-1', 'c-1', { zoneId: 'z-1' }).catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(ConflictException);
      expect(colocation.findUnique).toHaveBeenCalledWith({
        where: { id: 'c-0', deletedAt: null },
        select: { id: true, name: true, facility: { select: { id: true, name: true, deletedAt: true } } },
      });
      expect(error).toMatchObject({
        response: {
          message: expect.stringContaining('"Old Hall"'),
          colocationId: 'c-0',
          colocationName: 'Old Hall',
          facility: null,
        },
      });
      expect(zone.update).not.toHaveBeenCalled();
    });

    it('names a live facility in the conflict body', async () => {
      const { service } = build();
      zone.findFirst.mockResolvedValue({ ...zoneRow, colocationId: 'c-0' });
      colocation.findUnique.mockResolvedValue({
        id: 'c-0',
        name: 'Old Hall',
        facility: { id: 'f-0', name: 'Other', deletedAt: null },
      });

      await expect(service.attachZone('f-1', 'c-1', { zoneId: 'z-1' })).rejects.toMatchObject({
        response: { facility: { id: 'f-0', name: 'Other' } },
      });
    });

    it('moves without asking when the current colocation is tombstoned', async () => {
      const { service } = build();
      zone.findFirst.mockResolvedValue({ ...zoneRow, colocationId: 'c-0' });
      colocation.findUnique.mockResolvedValue(null);
      zone.update.mockResolvedValue({ ...zoneRow, colocationId: 'c-1' });

      await service.attachZone('f-1', 'c-1', { zoneId: 'z-1' });

      expect(zone.update).toHaveBeenCalledWith(expect.objectContaining({ data: { colocationId: 'c-1' } }));
    });

    it('moves on confirmMove without consulting the current owner', async () => {
      const { service } = build();
      zone.findFirst.mockResolvedValue({ ...zoneRow, colocationId: 'c-0' });
      zone.update.mockResolvedValue({ ...zoneRow, colocationId: 'c-1' });

      await service.attachZone('f-1', 'c-1', { zoneId: 'z-1', confirmMove: true });

      expect(colocation.findUnique).not.toHaveBeenCalled();
      expect(zone.update).toHaveBeenCalledWith(expect.objectContaining({ data: { colocationId: 'c-1' } }));
    });
  });

  describe('detachZone', () => {
    beforeEach(() => {
      vi.spyOn(ColocationRecord, 'findInFacilityOrThrow').mockResolvedValue(ColocationRecord.fromRow(colocationRow));
    });

    it('takes both locks and 404s a zone not attached to this colocation', async () => {
      const { service } = build();
      zone.findFirst.mockResolvedValue(null);

      await expect(service.detachZone('f-1', 'c-1', 'z-1')).rejects.toThrow('Zone not attached to this colocation');

      expect(tx.$executeRaw.mock.calls.map((call) => call[1])).toEqual(['colocation-zones:c-1', 'zone-colocation:z-1']);
      expect(zone.findFirst).toHaveBeenCalledWith({
        where: { id: 'z-1', colocationId: 'c-1', deletedAt: null, organizationId: 'org-1' },
      });
      expect(zone.update).not.toHaveBeenCalled();
    });

    it('clears the link and audits', async () => {
      const { service, logger } = build();
      zone.findFirst.mockResolvedValue({ ...zoneRow, colocationId: 'c-1' });
      zone.update.mockResolvedValue(zoneRow);

      await service.detachZone('f-1', 'c-1', 'z-1');

      expect(zone.update).toHaveBeenCalledWith(expect.objectContaining({ data: { colocationId: null } }));
      expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('Zone z-1 detached from colocation c-1'));
    });
  });
});
