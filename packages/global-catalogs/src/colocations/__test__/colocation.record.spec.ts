import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ColocationRecord } from '../colocation.record';

const row = {
  id: 'c-1',
  name: 'Building A',
  internalName: null,
  notes: null,
  facilityId: 'f-1',
  facility: { id: 'f-1', name: 'Equinix' },
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
};

const facilityInclude = { facility: { select: { id: true, name: true } } };

describe('ColocationRecord', () => {
  const colocation = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };
  const zone: { count: ReturnType<typeof vi.fn>; groupBy?: ReturnType<typeof vi.fn> } = { count: vi.fn() };
  const contact = { count: vi.fn() };
  const facility = { findUnique: vi.fn() };
  const tx = { colocation, zone, contact, facility, $executeRaw: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ colocation, contact, zone }, null);
    vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn(tx as never));
  });

  afterEach(() => vi.restoreAllMocks());

  it('lists the live colocations of one facility by name with the facility', async () => {
    colocation.findMany.mockResolvedValue([row]);
    colocation.count.mockResolvedValue(1);

    const result = await ColocationRecord.listPaginatedByFacility('f-1', {});

    expect(colocation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { facilityId: 'f-1', deletedAt: null },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: 50,
        include: facilityInclude,
      }),
    );
    expect(result.data[0]?.data.facility).toEqual({ id: 'f-1', name: 'Equinix' });
    expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
  });

  it('finds inside the facility, and 404s through a sibling facility', async () => {
    colocation.findFirst.mockResolvedValueOnce(row);

    const found = await ColocationRecord.findInFacilityOrThrow('f-1', 'c-1');

    expect(found.data.facility).toEqual({ id: 'f-1', name: 'Equinix' });
    expect(colocation.findFirst).toHaveBeenCalledWith({
      where: { id: 'c-1', facilityId: 'f-1', deletedAt: null },
      include: facilityInclude,
    });

    colocation.findFirst.mockResolvedValueOnce(null);
    await expect(ColocationRecord.findInFacilityOrThrow('f-2', 'c-1')).rejects.toThrow(NotFoundException);
    expect(colocation.findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: 'c-1', facilityId: 'f-2', deletedAt: null } }),
    );
  });

  it('creates under the facility with explicit fields, inside the given transaction', async () => {
    colocation.findFirst.mockResolvedValue(null);
    colocation.create.mockResolvedValue(row);

    await ColocationRecord.createOne('f-1', { name: 'Building A' }, tx as never);

    expect(colocation.create).toHaveBeenCalledWith({
      data: { facilityId: 'f-1', name: 'Building A', internalName: null, notes: null },
      include: facilityInclude,
    });
  });

  it('rejects a duplicate name within the facility case-insensitively before writing', async () => {
    colocation.findFirst.mockResolvedValue(row);

    await expect(ColocationRecord.createOne('f-1', { name: 'building a' })).rejects.toThrow(ConflictException);

    expect(colocation.findFirst).toHaveBeenCalledWith({
      where: { facilityId: 'f-1', name: { equals: 'building a', mode: 'insensitive' }, deletedAt: null },
    });
    expect(colocation.create).not.toHaveBeenCalled();
  });

  it('maps a unique-index race on create or update to 409', async () => {
    const violation = new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' });
    colocation.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(row).mockResolvedValueOnce(null);
    colocation.create.mockRejectedValue(violation);
    colocation.update.mockRejectedValue(violation);

    await expect(ColocationRecord.createOne('f-1', { name: 'Building A' })).rejects.toThrow(ConflictException);
    await expect(ColocationRecord.updateInFacility('f-1', 'c-1', { name: 'Building A' })).rejects.toThrow(
      ConflictException,
    );
  });

  it('updates only the sent keys', async () => {
    colocation.findFirst.mockResolvedValueOnce(row);
    colocation.update.mockResolvedValue({ ...row, notes: 'Hall 2' });

    await ColocationRecord.updateInFacility('f-1', 'c-1', { notes: 'Hall 2' });

    expect(colocation.findFirst).toHaveBeenCalledTimes(1);
    expect(colocation.update).toHaveBeenCalledWith({
      where: { id: 'c-1' },
      data: { notes: 'Hall 2' },
      include: facilityInclude,
    });
  });

  it('takes the colocation lock and refuses to delete while zones of any tenant or contacts remain', async () => {
    colocation.findFirst.mockResolvedValue(row);
    zone.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    contact.count.mockResolvedValue(2);

    await expect(ColocationRecord.deleteGuarded('f-1', 'c-1')).rejects.toThrow('1 zone(s) attached');
    expect(tx.$executeRaw.mock.calls[0]?.[1]).toBe('colocation-zones:c-1');
    expect(zone.count).toHaveBeenCalledWith({ where: { colocationId: 'c-1', deletedAt: null } });

    await expect(ColocationRecord.deleteGuarded('f-1', 'c-1')).rejects.toThrow('2 contact(s)');
    expect(colocation.update).not.toHaveBeenCalled();
  });

  it('soft-deletes when no zone or contact remains', async () => {
    colocation.findFirst.mockResolvedValue(row);
    zone.count.mockResolvedValue(0);
    contact.count.mockResolvedValue(0);
    colocation.update.mockResolvedValue({ ...row, deletedAt: new Date() });

    const deleted = await ColocationRecord.deleteGuarded('f-1', 'c-1');

    expect(colocation.update).toHaveBeenCalledWith({
      where: { id: 'c-1' },
      data: { deletedAt: expect.any(Date) },
      include: facilityInclude,
    });
    expect(colocation.delete).not.toHaveBeenCalled();
    expect(deleted.isDeleted).toBe(true);
  });

  it('creates under the facility lock after re-reading the facility', async () => {
    facility.findUnique.mockResolvedValue({
      id: 'f-1',
      name: 'Equinix',
      internalName: null,
      operator: null,
      website: null,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      deletedAt: null,
    });
    colocation.findFirst.mockResolvedValue(null);
    colocation.create.mockResolvedValue(row);

    await ColocationRecord.createInFacility('f-1', { name: 'Building A' });

    expect(tx.$executeRaw.mock.calls[0]?.[1]).toBe('facility-colocations:f-1');
    expect(colocation.create).toHaveBeenCalled();
  });

  it('refuses to create under a missing facility', async () => {
    facility.findUnique.mockResolvedValue(null);

    await expect(ColocationRecord.createInFacility('gone', { name: 'Building A' })).rejects.toThrow(NotFoundException);
    expect(colocation.create).not.toHaveBeenCalled();
  });

  it('reads the owner of a zone link, and none once the colocation is soft-deleted', async () => {
    const site = { id: 'c-1', name: 'Building A', facility: { id: 'f-1', name: 'Equinix', deletedAt: null } };
    colocation.findUnique.mockResolvedValueOnce(site).mockResolvedValueOnce(null);

    await expect(ColocationRecord.findLiveSiteById('c-1')).resolves.toEqual(site);
    expect(colocation.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'c-1', deletedAt: null } }),
    );
    await expect(ColocationRecord.findLiveSiteById('c-1')).resolves.toBeNull();
  });

  it('counts live zones of every tenant per colocation', async () => {
    zone.groupBy = vi.fn().mockResolvedValue([{ colocationId: 'c-1', _count: { _all: 3 } }]);

    const counts = await ColocationRecord.zoneCountsAcrossTenants(['c-1', 'c-2']);

    expect(zone.groupBy).toHaveBeenCalledWith({
      by: ['colocationId'],
      where: { colocationId: { in: ['c-1', 'c-2'] }, deletedAt: null },
      _count: { _all: true },
    });
    expect([...counts]).toEqual([['c-1', 3]]);
    await expect(ColocationRecord.zoneCountsAcrossTenants([])).resolves.toEqual(new Map());
  });

  it('searches the internal name only on the operator list', async () => {
    colocation.findMany.mockResolvedValue([]);
    colocation.count.mockResolvedValue(0);

    await ColocationRecord.listPaginatedByFacilityForOperator('f-1', { search: 'rack' });

    expect(colocation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: [{ OR: expect.arrayContaining([{ internalName: { contains: 'rack', mode: 'insensitive' } }]) }],
        }),
      }),
    );
  });
});
