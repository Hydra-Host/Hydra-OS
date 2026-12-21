import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma, RackFace, RackStatus } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RackRecord } from '../rack.record';

const rackInclude = {
  zone: { select: { id: true, name: true, region: { select: { id: true, name: true } } } },
  role: { select: { id: true, name: true } },
  organization: { select: { id: true, name: true } },
};

describe('RackRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    groupBy: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };

  const mockZone = { findUnique: vi.fn() };
  const mockAssignment = { findMany: vi.fn() };
  const mockDevice = { groupBy: vi.fn(), findMany: vi.fn() };
  const $queryRaw = vi.fn();
  const client = {
    rack: mockDelegate,
    zone: mockZone,
    deviceRackAssignment: mockAssignment,
    device: mockDevice,
    $queryRaw,
    $transaction: vi.fn((callback: (tx: unknown) => Promise<unknown>) => callback(client)),
  };

  const zoneId = 'zone-1';
  const orgId = 'org-1';

  const fullRack = {
    id: 'rack-1',
    name: 'PHX1-A2',
    facilityId: '15',
    status: RackStatus.ACTIVE,
    roleId: 'role-1',
    role: { id: 'role-1', name: 'Compute' },
    heightU: 42,
    startingUnit: 1,
    description: null,
    serial: null,
    assetTag: null,
    zoneId,
    zone: { id: zoneId, name: 'PHX1', region: { id: 'region-1', name: 'US West' } },
    organizationId: orgId,
    organization: { id: orgId, name: 'Hydra' },
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: null,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest(client, () => ({
      organizationId: orgId,
      permissions: new Set(['dcim:read', 'dcim:create', 'dcim:update', 'dcim:delete']),
    }));
    client.$transaction.mockImplementation((callback: (tx: unknown) => Promise<unknown>) => callback(client));
    $queryRaw.mockResolvedValue([{ id: 'rack-1', heightU: 42, startingUnit: 1, zoneId }]);
  });

  afterEach(() => vi.resetAllMocks());

  describe('listByZone', () => {
    it('auto-scopes by rack.organizationId (flat policy)', async () => {
      mockDelegate.findMany.mockResolvedValue([fullRack]);
      await RackRecord.listByZone(zoneId);

      expect(mockDelegate.findMany).toHaveBeenCalledWith({
        where: { zoneId, organizationId: orgId, deletedAt: null },
        orderBy: { name: 'asc' },
        include: rackInclude,
      });
    });
  });

  describe('countByRoleIds', () => {
    const racks = [
      { roleId: 'role-1', organizationId: orgId },
      { roleId: 'role-1', organizationId: orgId },
      { roleId: 'role-2', organizationId: orgId },
      { roleId: 'role-1', organizationId: 'other-tenant' },
      { roleId: 'role-2', organizationId: 'other-tenant' },
      { roleId: 'role-2', organizationId: 'other-tenant' },
      { roleId: 'role-3', organizationId: 'other-tenant' },
    ];

    beforeEach(() => {
      mockDelegate.groupBy.mockImplementation(
        (args: { where: { roleId: { in: string[] }; organizationId?: string } }) => {
          const matching = racks.filter(
            (rack) =>
              args.where.roleId.in.includes(rack.roleId) &&
              (args.where.organizationId === undefined || rack.organizationId === args.where.organizationId),
          );
          const byRole = new Map<string, number>();
          for (const rack of matching) byRole.set(rack.roleId, (byRole.get(rack.roleId) ?? 0) + 1);
          return Promise.resolve([...byRole].map(([roleId, count]) => ({ roleId, _count: { _all: count } })));
        },
      );
    });

    it('counts the racks of each role', async () => {
      const counts = await RackRecord.countByRoleIds(['role-1', 'role-2']);

      expect(counts.get('role-1')).toBe(2);
      expect(counts.get('role-2')).toBe(1);
    });

    it('has no entry for a role without racks', async () => {
      const counts = await RackRecord.countByRoleIds(['role-1', 'role-empty']);

      expect(counts.get('role-1')).toBe(2);
      expect(counts.get('role-empty') ?? 0).toBe(0);
    });

    it('pins the count to the caller organization so another tenant racks do not inflate it', async () => {
      const counts = await RackRecord.countByRoleIds(['role-1', 'role-2', 'role-3']);

      expect(mockDelegate.groupBy).toHaveBeenCalledWith({
        by: ['roleId'],
        where: { roleId: { in: ['role-1', 'role-2', 'role-3'] }, organizationId: orgId, deletedAt: null },
        _count: { _all: true },
      });
      expect([...counts]).toEqual([
        ['role-1', 2],
        ['role-2', 1],
      ]);
    });

    it('skips the query when no role ids are given', async () => {
      await expect(RackRecord.countByRoleIds([])).resolves.toEqual(new Map());
      expect(mockDelegate.groupBy).not.toHaveBeenCalled();
    });
  });

  describe('findByIdOrThrow', () => {
    it('auto-scopes by rack.organizationId', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullRack);
      const found = await RackRecord.findByIdOrThrow('rack-1');

      expect(found.data.id).toBe('rack-1');
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'rack-1', organizationId: orgId, deletedAt: null },
        include: rackInclude,
      });
    });

    it('throws NotFoundException for a foreign-tenant rack', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(RackRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
    });

    it('cross-tenant isolation: a foreign-tenant rack is invisible to the caller', async () => {
      const foreignRack = { ...fullRack, organizationId: 'other-tenant' };
      mockDelegate.findFirst.mockImplementation((args: { where: { organizationId?: unknown } }) =>
        Promise.resolve(args.where.organizationId === 'other-tenant' ? foreignRack : null),
      );

      await expect(RackRecord.findByIdOrThrow('rack-1')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'rack-1', organizationId: orgId, deletedAt: null },
        include: rackInclude,
      });
    });

    it('a platform (null-org) rack is invisible to tenants even if its parent zone is theirs', async () => {
      const platformRack = { ...fullRack, organizationId: null };
      mockDelegate.findFirst.mockImplementation((args: { where: { organizationId?: unknown } }) =>
        Promise.resolve(args.where.organizationId === null ? platformRack : null),
      );

      await expect(RackRecord.findByIdOrThrow('rack-1')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'rack-1', organizationId: orgId, deletedAt: null },
        include: rackInclude,
      });
    });
  });

  describe('create', () => {
    it('creates when parent zone is owned by the caller', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue(fullRack);

      await RackRecord.create({ name: 'PHX1-A2', zoneId });

      expect(mockZone.findUnique).toHaveBeenCalledWith({
        where: { id: zoneId, organizationId: orgId },
        select: { id: true },
      });
    });

    it('stamps rack.organizationId from ctx (matches the owning zone)', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue(fullRack);

      await RackRecord.create({ name: 'PHX1-A2', zoneId });

      const createCall = mockDelegate.create.mock.calls[0][0];
      expect(createCall.data.organizationId).toBe(orgId);
    });

    it('rejects when zone is not owned by the caller', async () => {
      mockZone.findUnique.mockResolvedValue(null);

      await expect(RackRecord.create({ name: 'PHX1-A2', zoneId })).rejects.toThrow(NotFoundException);
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('links the rack to a catalog rack role', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue(fullRack);

      const rack = await RackRecord.create({ name: 'PHX1-A2', zoneId, roleId: 'role-1' });

      expect(mockDelegate.create.mock.calls[0][0].data.roleId).toBe('role-1');
      expect(rack.data.role).toEqual({ id: 'role-1', name: 'Compute' });
    });

    it('rejects a facility ID another rack in the zone already uses', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' }),
      );

      await expect(RackRecord.create({ name: 'PHX1-A3', zoneId, facilityId: '15' })).rejects.toThrow(
        'Rack name and facility ID must be unique per zone',
      );
    });

    it('lets a new rack reuse the name of a soft-deleted one', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue(fullRack);

      await RackRecord.create({ name: 'PHX1-A2', zoneId });

      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { zoneId, name: 'PHX1-A2', deletedAt: null },
      });
    });

    it('rejects duplicate name in the same zone', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue({ id: 'existing' });

      await expect(RackRecord.create({ name: 'PHX1-A2', zoneId })).rejects.toThrow(ConflictException);
    });

    it('rejects heightU < 1', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue(null);

      await expect(RackRecord.create({ name: 'PHX1-A2', zoneId, heightU: 0 })).rejects.toThrow(BadRequestException);
    });

    it('rejects startingUnit < 1', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue(null);

      await expect(RackRecord.create({ name: 'PHX1-A2', zoneId, startingUnit: 0 })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects an unbounded heightU that would blow up getElevation', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue(null);

      await expect(RackRecord.create({ name: 'PHX1-A2', zoneId, heightU: 2_000_000_000 })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('rejects an unbounded startingUnit', async () => {
      mockZone.findUnique.mockResolvedValue({ id: zoneId });
      mockDelegate.findFirst.mockResolvedValue(null);

      await expect(RackRecord.create({ name: 'PHX1-A2', zoneId, startingUnit: 2_000_000_000 })).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('updateById', () => {
    it('updates within the caller org and pins WHERE to the record org', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullRack).mockResolvedValueOnce(null);
      mockDelegate.update.mockResolvedValue({ ...fullRack, name: 'PHX1-A3' });

      await RackRecord.updateById('rack-1', { name: 'PHX1-A3' });

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'rack-1', organizationId: orgId, deletedAt: null },
        data: { name: 'PHX1-A3' },
        include: rackInclude,
      });
    });

    it('throws NotFoundException when the rack is not visible to the caller', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(null);
      await expect(RackRecord.updateById('rack-1', { name: 'x' })).rejects.toThrow(NotFoundException);
    });

    it('rejects height reduction when a device would overflow', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullRack);
      mockAssignment.findMany.mockResolvedValue([{ position: 40, heightU: 4 }]);

      await expect(RackRecord.updateById('rack-1', { heightU: 30 })).rejects.toThrow(BadRequestException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('allows height reduction when no device would overflow', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullRack);
      mockAssignment.findMany.mockResolvedValue([{ position: 5, heightU: 2 }]);
      mockDelegate.update.mockResolvedValue({ ...fullRack, heightU: 24 });

      await RackRecord.updateById('rack-1', { heightU: 24 });

      expect(mockDelegate.update).toHaveBeenCalled();
    });

    it('ignores unpositioned devices when reducing height', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullRack);
      mockAssignment.findMany.mockResolvedValue([
        { position: 5, heightU: 2 },
        { position: null, heightU: 40 },
      ]);
      mockDelegate.update.mockResolvedValue({ ...fullRack, heightU: 24 });

      await RackRecord.updateById('rack-1', { heightU: 24 });

      expect(mockDelegate.update).toHaveBeenCalled();
    });

    it('locks the rack and checks assignments in the same transaction before shrinking', async () => {
      const calls: string[] = [];
      mockDelegate.findFirst.mockResolvedValueOnce(fullRack);
      $queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
        calls.push(strings.join('?').includes('FOR UPDATE') ? 'lock' : 'query');
        return [{ id: 'rack-1', heightU: 42, startingUnit: 1, zoneId }];
      });
      mockAssignment.findMany.mockImplementation(async () => {
        calls.push('findMany');
        return [];
      });
      mockDelegate.update.mockImplementation(async () => {
        calls.push('update');
        return { ...fullRack, heightU: 24 };
      });

      await RackRecord.updateById('rack-1', { heightU: 24 });

      expect(client.$transaction).toHaveBeenCalledTimes(1);
      expect(calls).toEqual(['lock', 'findMany', 'update']);
      expect(mockDelegate.update.mock.calls[0][0].where).toEqual({
        id: 'rack-1',
        organizationId: orgId,
        deletedAt: null,
      });
    });

    it('ignores assignments of soft-deleted devices when shrinking', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullRack);
      mockAssignment.findMany.mockResolvedValue([]);
      mockDelegate.update.mockResolvedValue({ ...fullRack, heightU: 24 });

      await RackRecord.updateById('rack-1', { heightU: 24 });

      expect(mockAssignment.findMany.mock.calls[0][0].where).toEqual({
        rackId: 'rack-1',
        deletedAt: null,
        device: { deletedAt: null },
      });
    });

    it('checks the starting unit read under the rack lock when shrinking', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce({ ...fullRack, startingUnit: 10 });
      $queryRaw.mockResolvedValue([{ id: 'rack-1', heightU: 42, startingUnit: 1, zoneId }]);
      mockAssignment.findMany.mockResolvedValue([{ position: 32, heightU: 1 }]);

      await expect(RackRecord.updateById('rack-1', { heightU: 30 })).rejects.toThrow(BadRequestException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('404s a shrink when the rack vanishes before the lock', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullRack);
      $queryRaw.mockResolvedValue([]);

      await expect(RackRecord.updateById('rack-1', { heightU: 30 })).rejects.toThrow(NotFoundException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('drops any client-supplied organizationId from the update body', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullRack);
      mockDelegate.update.mockResolvedValue(fullRack);

      await RackRecord.updateById('rack-1', {
        status: RackStatus.PLANNED,
        organizationId: 'victim-org-uuid',
      } as Parameters<typeof RackRecord.updateById>[1]);

      const updateCall = mockDelegate.update.mock.calls[0][0];
      expect(updateCall.data).not.toHaveProperty('organizationId');
    });
  });

  describe('deleteById', () => {
    const configureDeleteTx = (
      rackedDevices: number,
      lockRows = [{ id: 'rack-1', heightU: 42, startingUnit: 1, zoneId }],
      stamped = 1,
    ) => {
      const tx = {
        tagAssignment: { deleteMany: vi.fn() },
        deviceRackAssignment: {
          count: vi.fn().mockResolvedValue(rackedDevices),
          deleteMany: vi.fn(),
          updateMany: vi.fn(),
        },
        rack: { ...mockDelegate, updateMany: vi.fn().mockResolvedValue({ count: stamped }) },
        $queryRaw: vi.fn().mockResolvedValue(lockRows),
      };
      ActiveRecordRegistry.configureForTest(
        {
          rack: mockDelegate,
          $transaction: vi.fn((callback: (client: typeof tx) => Promise<void>) => callback(tx)),
        },
        () => ({ organizationId: orgId, permissions: new Set(['dcim:read', 'dcim:delete']) }),
      );
      mockDelegate.findFirst.mockResolvedValue(fullRack);
      return tx;
    };

    it('soft deletes within the caller org, pins WHERE to the record org and keeps the tag assignments', async () => {
      const tx = configureDeleteTx(0);
      await RackRecord.deleteById('rack-1');
      expect(tx.rack.updateMany).toHaveBeenCalledWith({
        where: { id: 'rack-1', organizationId: orgId, deletedAt: null },
        data: { deletedAt: expect.any(Date) },
      });
      expect(mockDelegate.update).not.toHaveBeenCalled();
      expect(mockDelegate.delete).not.toHaveBeenCalled();
      expect(tx.tagAssignment.deleteMany).not.toHaveBeenCalled();
    });

    it('locks the live rack first and stamps what is left of its assignments with the rack stamp', async () => {
      const tx = configureDeleteTx(0);
      await RackRecord.deleteById('rack-1');
      const [lockSql] = tx.$queryRaw.mock.calls[0] as [string[]];
      expect(lockSql.join('?')).toContain('"deletedAt" IS NULL FOR UPDATE');
      const { deletedAt } = tx.rack.updateMany.mock.calls[0][0].data;
      expect(tx.deviceRackAssignment.updateMany).toHaveBeenCalledWith({
        where: { rackId: 'rack-1', deletedAt: null },
        data: { deletedAt },
      });
      expect(tx.deviceRackAssignment.deleteMany).not.toHaveBeenCalled();
    });

    it('refuses to delete a rack that still holds live devices', async () => {
      const tx = configureDeleteTx(2);
      await expect(RackRecord.deleteById('rack-1')).rejects.toThrow(
        new ConflictException('Rack still holds 2 devices; unrack them before deleting it'),
      );
      expect(tx.deviceRackAssignment.count).toHaveBeenCalledWith({
        where: { rackId: 'rack-1', deletedAt: null, device: { deletedAt: null } },
      });
      expect(tx.deviceRackAssignment.updateMany).not.toHaveBeenCalled();
      expect(tx.rack.updateMany).not.toHaveBeenCalled();
    });

    it('names a single racked device in the singular', async () => {
      configureDeleteTx(1);
      await expect(RackRecord.deleteById('rack-1')).rejects.toThrow(
        new ConflictException('Rack still holds 1 device; unrack them before deleting it'),
      );
    });

    it('404s when the rack was deleted between the read and the lock', async () => {
      const tx = configureDeleteTx(0, []);
      await expect(RackRecord.deleteById('rack-1')).rejects.toThrow(NotFoundException);
      expect(tx.deviceRackAssignment.updateMany).not.toHaveBeenCalled();
      expect(tx.rack.updateMany).not.toHaveBeenCalled();
    });

    it('404s and leaves the assignments when the rack changed org between the read and the lock', async () => {
      const tx = configureDeleteTx(0, undefined, 0);
      await expect(RackRecord.deleteById('rack-1')).rejects.toThrow(new NotFoundException('Rack not found'));
      expect(tx.deviceRackAssignment.updateMany).not.toHaveBeenCalled();
    });

    it('throws NotFoundException for a foreign-tenant or soft-deleted rack', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(RackRecord.deleteById('rack-1')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.delete).not.toHaveBeenCalled();
      expect(mockDelegate.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: 'rack-1', deletedAt: null }) }),
      );
    });
  });

  describe('getElevation', () => {
    it('returns unit breakdown with correct occupancy', async () => {
      mockDelegate.findFirst.mockResolvedValue({ ...fullRack, startingUnit: 1, heightU: 4 });
      mockAssignment.findMany.mockResolvedValue([
        { face: RackFace.FRONT, heightU: 2, position: 2, device: { id: 'dev-1', name: 'server-1', role: 'Server' } },
      ]);

      const { units } = await RackRecord.getElevation('rack-1', RackFace.FRONT);

      expect(units).toHaveLength(4);
      expect(units[0]).toEqual({ unit: 1, face: RackFace.FRONT, occupied: false, device: null });
      expect(units[1]).toMatchObject({ unit: 2, face: RackFace.FRONT, occupied: true });
      expect(units[2]).toMatchObject({ unit: 3, face: RackFace.FRONT, occupied: true });
      expect(units[3]).toMatchObject({ unit: 4, face: RackFace.FRONT, occupied: false });
    });

    it('moves unpositioned devices from unit occupancy to the 0U strip', async () => {
      mockDelegate.findFirst.mockResolvedValue({ ...fullRack, startingUnit: 1, heightU: 4 });
      mockAssignment.findMany.mockResolvedValue([
        { face: RackFace.FRONT, heightU: 0, position: null, device: { id: 'pdu-1', name: 'pdu-a', role: 'PDU' } },
        { face: RackFace.FRONT, heightU: 1, position: 3, device: { id: 'dev-1', name: 'server-1', role: 'Server' } },
      ]);

      const { units, zeroU } = await RackRecord.getElevation('rack-1', RackFace.FRONT);

      expect(units.map((u) => u.device?.id ?? null)).toEqual([null, null, 'dev-1', null]);
      expect(zeroU).toEqual([{ id: 'pdu-1', name: 'pdu-a', role: 'PDU', face: RackFace.FRONT }]);
    });

    it('throws when the rack is not visible to the caller', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(RackRecord.getElevation('rack-1')).rejects.toThrow(NotFoundException);
    });
  });

  describe('siblings', () => {
    it('walks the neighbouring racks of the same zone by name within the caller org', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce({ id: 'rack-0', name: 'PHX1-A1' }).mockResolvedValueOnce(null);
      const rack = RackRecord.fromRow(fullRack);

      const siblings = await rack.siblings();

      expect(mockDelegate.findFirst).toHaveBeenNthCalledWith(1, {
        where: { zoneId, name: { lt: 'PHX1-A2' }, organizationId: orgId, deletedAt: null },
        orderBy: { name: 'desc' },
        select: { id: true, name: true },
      });
      expect(mockDelegate.findFirst).toHaveBeenNthCalledWith(2, {
        where: { zoneId, name: { gt: 'PHX1-A2' }, organizationId: orgId, deletedAt: null },
        orderBy: { name: 'asc' },
        select: { id: true, name: true },
      });
      expect(siblings).toEqual({
        prev: { id: 'rack-0', name: 'PHX1-A1', zone: { id: zoneId, name: 'PHX1' } },
        next: null,
      });
    });
  });

  describe('unrackedInZone', () => {
    it('counts unracked devices of the zone supplied by the caller org', async () => {
      mockDevice.groupBy.mockResolvedValue([{ role: 'PDU', _count: { _all: 2 } }]);

      const counts = await RackRecord.unrackedInZone(zoneId);

      expect(mockDevice.groupBy).toHaveBeenCalledWith({
        by: ['role'],
        where: { supplierId: orgId, zoneId, deletedAt: null, NOT: { rackAssignment: { is: { deletedAt: null } } } },
        _count: { _all: true },
      });
      expect(counts).toEqual([{ role: 'PDU', count: 2 }]);
    });
  });
  describe('rackableDevices', () => {
    it('lists unracked devices of the rack zone supplied by the caller org', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullRack);
      mockDevice.findMany.mockResolvedValue([{ id: 'pdu-1', name: 'pdu-a', role: 'PDU' }]);

      const devices = await RackRecord.rackableDevices('rack-1', 'pdu');

      expect(mockDevice.findMany.mock.calls[0][0].where).toMatchObject({ supplierId: orgId, zoneId });
      expect(devices).toEqual([{ id: 'pdu-1', name: 'pdu-a', role: 'PDU' }]);
    });

    it('throws when the rack is not visible to the caller', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(RackRecord.rackableDevices('rack-1')).rejects.toThrow(NotFoundException);
    });
  });
});
