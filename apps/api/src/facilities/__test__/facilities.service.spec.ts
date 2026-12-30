import { ForbiddenException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { FacilityRecord } from '@repo/global-catalogs';
import type { ContextService } from 'src/common/context/context.service';
import { SupportContactRecord } from 'src/common/support-contact.record';
import type { LoggerService } from 'src/logger/logger.service';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FacilitiesService } from '../facilities.service';

const row = {
  id: 'f-1',
  name: 'Equinix',
  internalName: 'EQX',
  operator: 'Equinix Inc',
  website: 'https://equinix.com',
  notes: null,
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
  deletedAt: null,
};
const meta = { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 };

function build(options: { operator?: boolean; dcimRead?: boolean } = {}) {
  const requirePermission = vi.fn(() => {
    if (options.dcimRead === false) throw new ForbiddenException('Missing permission: dcim:read');
  });
  const requireInstanceOperator = vi.fn(() => {
    if (options.operator === false) throw new ForbiddenException('operator only');
  });
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new FacilitiesService(
    {
      requirePermission,
      requireInstanceOperator,
      buildAuditPayload: () => ({ triggeredBy: 'u-1', triggeredByEmail: 'a@b.c' }),
    } as unknown as ContextService,
    logger as unknown as LoggerService,
  );
  return { service, requirePermission, requireInstanceOperator, logger };
}

describe('FacilitiesService', () => {
  const colocation = { groupBy: vi.fn() };
  const contact = { groupBy: vi.fn() };

  beforeEach(() => {
    ActiveRecordRegistry.configureForTest({ colocation, contact }, null);
    colocation.groupBy.mockResolvedValue([]);
    contact.groupBy.mockResolvedValue([]);
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
    vi.restoreAllMocks();
  });

  it('lists with dcim read and maps live counts without the operator gate', async () => {
    const { service, requireInstanceOperator, requirePermission } = build();
    vi.spyOn(FacilityRecord, 'listPaginated').mockResolvedValue({
      data: [FacilityRecord.fromRow(row)],
      meta,
    });
    colocation.groupBy.mockResolvedValue([{ facilityId: 'f-1', _count: { _all: 2 } }]);
    contact.groupBy.mockResolvedValue([{ facilityId: 'f-1', _count: { _all: 1 } }]);

    const result = await service.list({ page: 1 });

    expect(requirePermission).toHaveBeenCalledWith('dcim', 'read');
    expect(requireInstanceOperator).not.toHaveBeenCalled();
    expect(result.meta).toEqual(meta);
    expect(result.data).toEqual([
      {
        id: 'f-1',
        name: 'Equinix',
        operator: 'Equinix Inc',
        website: 'https://equinix.com',
        notes: null,
        colocationCount: 2,
        contactCount: 1,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      },
    ]);
  });

  it('findById maps contact roles and never exposes internalName', async () => {
    const { service } = build();
    vi.spyOn(FacilityRecord, 'findByIdOrThrow').mockResolvedValue(FacilityRecord.fromRow(row));
    vi.spyOn(SupportContactRecord, 'listFor').mockResolvedValue([
      { id: 'c-1', name: 'Jane', title: 'NOC', email: 'jane@eqx.com', phone: null, roles: ['Support'] },
    ]);

    const result = await service.findById('f-1');

    expect(result).not.toHaveProperty('internalName');
    expect(result.contacts).toEqual([
      { id: 'c-1', name: 'Jane', title: 'NOC', email: 'jane@eqx.com', phone: null, roles: ['Support'] },
    ]);
  });

  it('requires dcim:read before listing and does not read the store without it', async () => {
    const { service, requirePermission } = build();
    vi.spyOn(FacilityRecord, 'listPaginated').mockResolvedValue({ data: [], meta });
    await service.list({ page: 1 });
    expect(requirePermission).toHaveBeenCalledWith('dcim', 'read');

    const denied = build({ dcimRead: false });
    const listPaginated = vi.spyOn(FacilityRecord, 'listPaginated');
    listPaginated.mockClear();
    await expect(denied.service.list({ page: 1 })).rejects.toThrow(ForbiddenException);
    expect(listPaginated).not.toHaveBeenCalled();
  });

  it('requires dcim:read before reading a facility and does not read the store without it', async () => {
    const { service, requirePermission } = build();
    vi.spyOn(FacilityRecord, 'findByIdOrThrow').mockResolvedValue(FacilityRecord.fromRow(row));
    vi.spyOn(SupportContactRecord, 'listFor').mockResolvedValue([]);
    await service.findById('f-1');
    expect(requirePermission).toHaveBeenCalledWith('dcim', 'read');

    const denied = build({ dcimRead: false });
    const findByIdOrThrow = vi.spyOn(FacilityRecord, 'findByIdOrThrow');
    const listFor = vi.spyOn(SupportContactRecord, 'listFor');
    findByIdOrThrow.mockClear();
    listFor.mockClear();
    await expect(denied.service.findById('f-1')).rejects.toThrow(ForbiddenException);
    expect(findByIdOrThrow).not.toHaveBeenCalled();
    expect(listFor).not.toHaveBeenCalled();
  });

  it('stops writes at the operator gate before touching the record', async () => {
    const { service } = build({ operator: false });
    const createOne = vi.spyOn(FacilityRecord, 'createOne');
    const updateById = vi.spyOn(FacilityRecord, 'updateById');
    const deleteGuarded = vi.spyOn(FacilityRecord, 'deleteGuarded');

    await expect(service.create({ name: 'x' })).rejects.toThrow(ForbiddenException);
    await expect(service.update('f-1', { name: 'x' })).rejects.toThrow(ForbiddenException);
    await expect(service.delete('f-1')).rejects.toThrow(ForbiddenException);

    expect(createOne).not.toHaveBeenCalled();
    expect(updateById).not.toHaveBeenCalled();
    expect(deleteGuarded).not.toHaveBeenCalled();
  });

  it('create and delete delegate to the record and write one audit line each', async () => {
    const { service, logger } = build();
    vi.spyOn(FacilityRecord, 'createOne').mockResolvedValue(FacilityRecord.fromRow(row));
    const deleteGuarded = vi.spyOn(FacilityRecord, 'deleteGuarded').mockResolvedValue(FacilityRecord.fromRow(row));

    const created = await service.create({ name: 'Equinix' });
    await service.delete('f-1');

    expect(created.colocationCount).toBe(0);
    expect(deleteGuarded).toHaveBeenCalledWith('f-1');
    expect(logger.log.mock.calls.map((call) => String(call[0]))).toEqual([
      expect.stringContaining('Facility created: f-1'),
      expect.stringContaining('Facility deleted: f-1'),
    ]);
  });
});
