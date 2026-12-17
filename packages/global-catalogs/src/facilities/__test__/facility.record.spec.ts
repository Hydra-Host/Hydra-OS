// Proves FacilityRecord reads live rows, keeps names unique case-insensitively, and guards deletes under the facility lock.
import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FacilityRecord } from '../facility.record';

const row = {
  id: 'f-1',
  name: 'Equinix',
  internalName: null,
  operator: 'Equinix Inc',
  website: null,
  notes: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  deletedAt: null,
};

describe('FacilityRecord', () => {
  const facility = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };
  const colocation = { count: vi.fn() };
  const contact = { count: vi.fn() };
  const tx = { facility, colocation, contact, $executeRaw: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ facility, contact }, null);
    vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn(tx as never));
  });

  afterEach(() => vi.restoreAllMocks());

  it('lists live facilities by name, 50 per page, without searching the internal name', async () => {
    facility.findMany.mockResolvedValue([row]);
    facility.count.mockResolvedValue(1);

    const result = await FacilityRecord.listPaginated({ search: 'equi' });

    expect(facility.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deletedAt: null,
          AND: [
            {
              OR: [
                { name: { contains: 'equi', mode: 'insensitive' } },
                { operator: { contains: 'equi', mode: 'insensitive' } },
              ],
            },
          ],
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        take: 50,
      }),
    );
    expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
  });

  it('searches the internal name only on the operator list', async () => {
    facility.findMany.mockResolvedValue([]);
    facility.count.mockResolvedValue(0);

    await FacilityRecord.listPaginatedForOperator({ search: 'dal' });

    expect(facility.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          AND: [
            expect.objectContaining({
              OR: expect.arrayContaining([{ internalName: { contains: 'dal', mode: 'insensitive' } }]),
            }),
          ],
        }),
      }),
    );
  });

  it('finds by id pinned to undeleted rows, or throws', async () => {
    facility.findUnique.mockResolvedValueOnce(row);

    const found = await FacilityRecord.findByIdOrThrow('f-1');

    expect(found.data.id).toBe('f-1');
    expect(facility.findUnique).toHaveBeenCalledWith({ where: { id: 'f-1', deletedAt: null } });

    facility.findUnique.mockResolvedValueOnce(null);
    await expect(FacilityRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
  });

  it('creates with explicit fields, nulling omitted optionals', async () => {
    facility.findFirst.mockResolvedValue(null);
    facility.create.mockResolvedValue(row);

    await FacilityRecord.createOne({ name: 'Equinix', operator: 'Equinix Inc' });

    expect(facility.create).toHaveBeenCalledWith({
      data: { name: 'Equinix', internalName: null, operator: 'Equinix Inc', website: null, notes: null },
    });
  });

  it('rejects a duplicate name case-insensitively before writing', async () => {
    facility.findFirst.mockResolvedValue(row);

    await expect(FacilityRecord.createOne({ name: 'equinix' })).rejects.toThrow(ConflictException);

    expect(facility.findFirst).toHaveBeenCalledWith({
      where: { name: { equals: 'equinix', mode: 'insensitive' }, deletedAt: null },
    });
    expect(facility.create).not.toHaveBeenCalled();
  });

  it('maps a unique-index race on create or update to 409', async () => {
    const violation = new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' });
    facility.findFirst.mockResolvedValue(null);
    facility.findUnique.mockResolvedValue(row);
    facility.create.mockRejectedValue(violation);
    facility.update.mockRejectedValue(violation);

    await expect(FacilityRecord.createOne({ name: 'Equinix' })).rejects.toThrow(
      new ConflictException('A facility with this name already exists'),
    );
    await expect(FacilityRecord.updateById('f-1', { name: 'Equinix' })).rejects.toThrow(ConflictException);
  });

  it('updates only the sent keys and excludes itself from the name check', async () => {
    facility.findUnique.mockResolvedValue(row);
    facility.findFirst.mockResolvedValue(null);
    facility.update.mockResolvedValue({ ...row, name: 'Equinix DC' });

    const updated = await FacilityRecord.updateById('f-1', { name: 'Equinix DC', notes: null });

    expect(facility.findFirst).toHaveBeenCalledWith({
      where: { name: { equals: 'Equinix DC', mode: 'insensitive' }, id: { not: 'f-1' }, deletedAt: null },
    });
    expect(facility.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ name: 'Equinix DC', notes: null }) }),
    );
    expect(facility.update.mock.calls[0]?.[0].data).not.toHaveProperty('operator');
    expect(updated.data.name).toBe('Equinix DC');
  });

  it('404s on update and delete of a missing facility', async () => {
    facility.findUnique.mockResolvedValue(null);

    await expect(FacilityRecord.updateById('missing', { name: 'x' })).rejects.toThrow(NotFoundException);
    await expect(FacilityRecord.deleteGuarded('missing')).rejects.toThrow(NotFoundException);
    expect(facility.update).not.toHaveBeenCalled();
  });

  it('takes the facility lock and refuses to delete while live colocations or contacts remain', async () => {
    facility.findUnique.mockResolvedValue(row);
    colocation.count.mockResolvedValueOnce(2).mockResolvedValueOnce(0);
    contact.count.mockResolvedValue(1);

    await expect(FacilityRecord.deleteGuarded('f-1')).rejects.toThrow('2 colocation(s)');
    expect(tx.$executeRaw.mock.calls[0]?.[1]).toBe('facility-colocations:f-1');
    expect(colocation.count).toHaveBeenCalledWith({ where: { facilityId: 'f-1', deletedAt: null } });

    await expect(FacilityRecord.deleteGuarded('f-1')).rejects.toThrow('1 contact(s)');
    expect(contact.count).toHaveBeenCalledWith({ where: { facilityId: 'f-1', deletedAt: null } });
    expect(facility.update).not.toHaveBeenCalled();
  });

  it('soft-deletes when no live children remain', async () => {
    facility.findUnique.mockResolvedValue(row);
    colocation.count.mockResolvedValue(0);
    contact.count.mockResolvedValue(0);
    facility.update.mockResolvedValue({ ...row, deletedAt: new Date() });

    const deleted = await FacilityRecord.deleteGuarded('f-1');

    expect(facility.update).toHaveBeenCalledWith({
      where: { id: 'f-1' },
      data: { deletedAt: expect.any(Date) },
    });
    expect(facility.delete).not.toHaveBeenCalled();
    expect(deleted.isDeleted).toBe(true);
  });
});
