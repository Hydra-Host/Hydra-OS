import { ForbiddenException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZoneRecord } from '../zone.record';

describe('ZoneRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
    groupBy: vi.fn(),
  };

  const orgId = 'org-1';

  const fullZone = {
    id: 'zone-1',
    name: 'phx-az1',
    uuidSuffix: 'zone1',
    internalName: null,
    organizationId: orgId,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
    approvalState: 'APPROVED' as const,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest({ zone: mockDelegate }, () => ({
      organizationId: orgId,
      permissions: new Set(['zone:read', 'zone:create', 'zone:update', 'zone:delete']),
    }));
  });

  afterEach(() => vi.resetAllMocks());

  describe('findAllActive', () => {
    it('auto-scopes by ctx.organizationId and filters soft-deletes', async () => {
      mockDelegate.findMany.mockResolvedValue([fullZone]);
      await ZoneRecord.findAllActive();

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { deletedAt: null, organizationId: orgId },
          orderBy: { name: 'asc' },
        }),
      );
    });

    it("pushes region and colocation filters into the where and counts the caller's live devices and racks", async () => {
      mockDelegate.findMany.mockResolvedValue([
        { ...fullZone, region: { id: 'r-1', name: 'US East' }, _count: { contacts: 1, devices: 3, racks: 2 } },
      ]);
      const [zone] = await ZoneRecord.findAllActive({ regionId: 'r-1', colocationId: 'c-1' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { deletedAt: null, regionId: 'r-1', colocationId: 'c-1', organizationId: orgId },
          include: expect.objectContaining({
            region: { select: { id: true, name: true } },
            _count: {
              select: {
                contacts: { where: { deletedAt: null } },
                devices: { where: { deletedAt: null, supplierId: orgId } },
                racks: { where: { organizationId: orgId, deletedAt: null } },
              },
            },
          }),
        }),
      );
      expect(zone.toListItem()).toMatchObject({ region: { id: 'r-1', name: 'US East' }, deviceCount: 3, rackCount: 2 });
    });
  });

  describe('countByRegionIds / countByColocationIds', () => {
    it('groups tenant-scoped live zones by the parent id and skips the lookup for no ids', async () => {
      mockDelegate.groupBy.mockResolvedValue([
        { regionId: 'r-1', _count: { _all: 4 } },
        { regionId: null, _count: { _all: 9 } },
      ]);

      const counts = await ZoneRecord.countByRegionIds(['r-1', 'r-2']);

      expect(mockDelegate.groupBy).toHaveBeenCalledWith({
        by: ['regionId'],
        where: { regionId: { in: ['r-1', 'r-2'] }, deletedAt: null, organizationId: orgId },
        _count: { _all: true },
      });
      expect([...counts]).toEqual([['r-1', 4]]);

      mockDelegate.groupBy.mockClear();
      expect(await ZoneRecord.countByColocationIds([])).toEqual(new Map());
      expect(mockDelegate.groupBy).not.toHaveBeenCalled();
    });
  });

  describe('listPaginatedInColocation', () => {
    it('pins the org and colocation, sorts by name then id and maps the counts', async () => {
      mockDelegate.findMany.mockResolvedValue([
        { id: 'zone-1', name: 'phx-az1', createdAt: fullZone.createdAt, _count: { devices: 5, racks: 1 } },
      ]);
      mockDelegate.count.mockResolvedValue(1);

      const page = await ZoneRecord.listPaginatedInColocation('c-1', { page: 1 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { colocationId: 'c-1', deletedAt: null, organizationId: orgId },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
        }),
      );
      expect(page.data).toEqual([
        { id: 'zone-1', name: 'phx-az1', deviceCount: 5, rackCount: 1, createdAt: fullZone.createdAt },
      ]);
    });
  });

  describe('setColocation', () => {
    it('requires zone:update', () => {
      ActiveRecordRegistry.configureForTest({ zone: mockDelegate }, () => ({
        organizationId: orgId,
        permissions: new Set(['zone:read']),
      }));

      expect(() => ZoneRecord.fromRow(fullZone).setColocation('c-1')).toThrow(ForbiddenException);
    });
  });

  describe('findActiveById', () => {
    it('auto-scopes by ctx.organizationId', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullZone);
      const r = await ZoneRecord.findActiveById('zone-1');

      expect(r?.data.id).toBe('zone-1');
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'zone-1', deletedAt: null, organizationId: orgId },
      });
    });

    it('returns null when not found in the caller org', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      const r = await ZoneRecord.findActiveById('zone-1');
      expect(r).toBeNull();
    });

    it('cross-tenant isolation: a zone owned by another tenant is invisible to the caller', async () => {
      const foreignZone = { ...fullZone, organizationId: 'other-tenant' };
      mockDelegate.findFirst.mockImplementation((args: { where: { organizationId?: string } }) =>
        Promise.resolve(args.where.organizationId === 'other-tenant' ? foreignZone : null),
      );

      const r = await ZoneRecord.findActiveById('zone-1');
      expect(r).toBeNull();
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'zone-1', deletedAt: null, organizationId: orgId },
      });
    });
  });

  describe('findFullActiveById', () => {
    it('auto-scopes and includes the relation graph', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullZone);
      await ZoneRecord.findFullActiveById('zone-1');

      expect(mockDelegate.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'zone-1', deletedAt: null, organizationId: orgId },
          include: expect.objectContaining({
            region: { select: { id: true, name: true } },
            organization: { select: { id: true, name: true } },
            colocation: { select: { id: true, name: true, facility: { select: { id: true, name: true } } } },
          }),
        }),
      );
    });

    it('presents the region, organization and colocation with its facility', async () => {
      mockDelegate.findFirst.mockResolvedValue({
        ...fullZone,
        organization: { id: orgId, name: 'Hydra' },
        region: null,
        colocation: { id: 'c-1', name: 'Cage 4', facility: { id: 'f-1', name: 'PHX1' } },
      });
      const zone = await ZoneRecord.findFullActiveById('zone-1');

      expect(zone?.toResponse()).toMatchObject({
        organization: { id: orgId, name: 'Hydra' },
        region: null,
        colocation: { id: 'c-1', name: 'Cage 4', facility: { id: 'f-1', name: 'PHX1' } },
      });
    });
  });

  describe('fromCreateRequest / build (tenant stamping)', () => {
    it('stamps organizationId from ctx and derives uuidSuffix from the id', () => {
      const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeee54321';
      const record = ZoneRecord.fromCreateRequest(
        {
          name: 'phx-az2',
          primaryAddress: {
            addressLineOne: '123 Main St',
            city: 'Phoenix',
            countryCode: 'US',
            latitude: 33.45,
            longitude: -112.07,
            timezone: 'America/Phoenix',
          },
          contacts: [
            {
              name: 'Ops Lead',
              title: 'Operations',
              email: 'ops@example.com',
              phone: '+14155550123',
              contactType: 'Technical',
              isShippingContact: false,
            },
          ],
        },
        id,
      );
      expect(record.data.organizationId).toBe(orgId);
      expect(record.data.name).toBe('phx-az2');
      expect(record.data.id).toBe(id);
      expect(record.data.uuidSuffix).toBe('54321');
      expect(record.isNew).toBe(true);
    });

    it('rejects a caller without zone:create', () => {
      ActiveRecordRegistry.configureForTest({ zone: mockDelegate }, () => ({
        organizationId: orgId,
        permissions: new Set(['zone:read', 'zone:update', 'zone:delete']),
      }));

      expect(() =>
        ZoneRecord.fromCreateRequest({ name: 'phx-az2', primaryAddress: {}, contacts: [] } as never, 'id-54321'),
      ).toThrow(ForbiddenException);
    });
  });

  describe('soft delete (set deletedAt + save)', () => {
    it('save() on a soft-deleted record routes through update with the tenant-scoped where', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullZone);
      mockDelegate.update.mockResolvedValue({ ...fullZone, deletedAt: new Date() });

      const record = await ZoneRecord.findActiveById('zone-1');
      expect(record).not.toBeNull();
      await record!.delete();

      expect(mockDelegate.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'zone-1', organizationId: orgId },
          data: expect.objectContaining({ deletedAt: expect.any(Date) }),
        }),
      );
    });
  });

  describe('approval state', () => {
    it('builds an approved record that markPending turns pending', () => {
      const zone = ZoneRecord.fromCreateRequest({ name: 'phx-az1' } as never, 'zone-aaaa1');

      expect(zone.isPending).toBe(false);
      expect(zone.markPending().isPending).toBe(true);
      expect(zone.data.approvalState).toBe('PENDING');
    });

    it('returns the state from both response methods', () => {
      const zone = ZoneRecord.fromRow({ ...fullZone, approvalState: 'PENDING' });

      expect(zone.toResponse().approvalState).toBe('PENDING');
      expect(zone.toListItem().approvalState).toBe('PENDING');
    });
  });
});
