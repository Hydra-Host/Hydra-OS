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
const listInclude = { ...facilityInclude, _count: { select: { contacts: { where: { deletedAt: null } } } } };

describe('ColocationRecord', () => {
  const colocation = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };
  const zone = { count: vi.fn() };
  const contact = { count: vi.fn() };
  const tx = { colocation, zone, contact, $executeRaw: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ colocation }, () => ({ organizationId: 'org-1', system: true }));
    vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn(tx as never));
  });

  afterEach(() => vi.restoreAllMocks());

  it('lists the live colocations of one facility by name with facility and live contact count', async () => {
    colocation.findMany.mockResolvedValue([{ ...row, _count: { contacts: 3 } }]);
    colocation.count.mockResolvedValue(1);

    const result = await ColocationRecord.listPaginatedByFacility('f-1', {});

    expect(colocation.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { facilityId: 'f-1', deletedAt: null },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: 50,
        include: listInclude,
      }),
    );
    expect(result.data[0].data._count).toEqual({ contacts: 3 });
    expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
  });

  it('finds inside the facility with contacts, and 404s through a sibling facility', async () => {
    colocation.findFirst.mockResolvedValueOnce({ ...row, _count: { contacts: 0 }, contacts: [] });

    const found = await ColocationRecord.findInFacilityOrThrow('f-1', 'c-1');

    expect(found.data.facility).toEqual({ id: 'f-1', name: 'Equinix' });
    expect(colocation.findFirst).toHaveBeenCalledWith({
      where: { id: 'c-1', facilityId: 'f-1', deletedAt: null },
      include: expect.objectContaining({
        ...listInclude,
        contacts: expect.objectContaining({ where: { deletedAt: null }, orderBy: { name: 'asc' } }),
      }),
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
      data: { facilityId: 'f-1', name: 'Building A', notes: null },
      include: listInclude,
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
      include: listInclude,
    });
  });

  it('takes the colocation lock and refuses to delete while zones of any tenant or contacts remain', async () => {
    colocation.findFirst.mockResolvedValue(row);
    zone.count.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    contact.count.mockResolvedValue(2);

    await expect(ColocationRecord.deleteGuarded('f-1', 'c-1')).rejects.toThrow('1 zone(s) attached');
    expect(tx.$executeRaw.mock.calls[0][1]).toBe('colocation-zones:c-1');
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
});
