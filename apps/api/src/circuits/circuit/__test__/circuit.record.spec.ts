import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { CircuitStatus, Prisma, TagObjectType } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CircuitRecord } from '../circuit.record';

describe('CircuitRecord', () => {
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

  const fullCircuit = {
    id: 'c-1',
    cid: 'CKT-001',
    status: CircuitStatus.ACTIVE,
    installDate: null,
    terminationDate: null,
    commitRate: null,
    description: null,
    comments: null,
    providerId: 'p-1',
    circuitTypeId: 'ct-1',
    organizationId: orgId,
    provider: { id: 'p-1', name: 'Cogent' },
    circuitType: { id: 'ct-1', name: 'Transit', color: 'aa1409' },
    organization: { id: orgId, name: 'Acme' },
    terminations: [],
    _count: { bgpSessions: 0 },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const summaryInclude = {
    provider: { select: { id: true, name: true } },
    circuitType: { select: { id: true, name: true, color: true } },
    organization: { select: { id: true, name: true } },
    terminations: {
      include: {
        zone: { select: { id: true, name: true, region: { select: { id: true, name: true } } } },
        providerNetwork: { select: { id: true, name: true } },
      },
      where: { deletedAt: null },
      orderBy: { termSide: 'asc' },
    },
    _count: { select: { bgpSessions: { where: { organizationId: orgId } } } },
  };

  beforeEach(() => {
    vi.resetAllMocks();
    ActiveRecordRegistry.configureForTest({ circuit: mockDelegate }, () => ({
      organizationId: orgId,
      permissions: new Set(['network:read', 'network:create', 'network:update', 'network:delete']),
    }));
  });

  afterEach(() => vi.resetAllMocks());

  describe('listPaginated', () => {
    it('applies default sort + page size + scoped where to both findMany and count', async () => {
      mockDelegate.findMany.mockResolvedValue([fullCircuit]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await CircuitRecord.listPaginated({ page: 1 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: orgId },
          orderBy: [{ cid: 'asc' }, { id: 'asc' }],
          skip: 0,
          take: 50,
        }),
      );
      expect(mockDelegate.count).toHaveBeenCalledWith({ where: { organizationId: orgId } });
      expect(result.data).toHaveLength(1);
      expect(result.data[0].data.id).toBe('c-1');
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('selects provider, circuit type, organization and terminations on list reads', async () => {
      mockDelegate.findMany.mockResolvedValue([fullCircuit]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await CircuitRecord.listPaginated({ page: 1 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ include: summaryInclude }));
      expect(result.data[0].data.provider).toEqual({ id: 'p-1', name: 'Cogent' });
      expect(result.data[0].data.circuitType).toEqual({ id: 'ct-1', name: 'Transit', color: 'aa1409' });
    });

    it('merges discrete filter params (providerId, circuitTypeId, status) into the scoped where', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await CircuitRecord.listPaginated({
        page: 1,
        providerId: 'p-1',
        circuitTypeId: 'ct-1',
        status: CircuitStatus.OFFLINE,
      });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [{ providerId: 'p-1' }, { circuitTypeId: 'ct-1' }, { status: CircuitStatus.OFFLINE }],
          },
        }),
      );
    });

    it('filters by zone on either termination side', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await CircuitRecord.listPaginated({ page: 1, zoneId: 'z-1' });

      expect(mockDelegate.findMany.mock.calls[0][0].where.AND).toContainEqual({
        terminations: { some: { zoneId: 'z-1', deletedAt: null } },
      });
    });

    it('matches a zone and a provider network on separate terminations', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await CircuitRecord.listPaginated({ page: 1, zoneId: 'z-1', providerNetworkId: 'pn-1' });

      const { AND } = mockDelegate.findMany.mock.calls[0][0].where;
      expect(AND).toContainEqual({ terminations: { some: { zoneId: 'z-1', deletedAt: null } } });
      expect(AND).toContainEqual({ terminations: { some: { providerNetworkId: 'pn-1', deletedAt: null } } });
    });

    it('turns a zone filter pill into a match on either termination side', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await CircuitRecord.listPaginated({ page: 1, filters: 'zone:eq:AMS1' });

      expect(mockDelegate.findMany.mock.calls[0][0].where.AND).toContainEqual({
        terminations: {
          some: { AND: [{ deletedAt: null }, { zone: { name: { equals: 'AMS1', mode: 'insensitive' } } }] },
        },
      });
    });

    it('translates `search` into OR across cid and description with case-insensitive contains', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await CircuitRecord.listPaginated({ page: 1, search: 'ACME-42' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [
              {
                OR: [
                  { cid: { contains: 'ACME-42', mode: 'insensitive' } },
                  { description: { contains: 'ACME-42', mode: 'insensitive' } },
                ],
              },
            ],
          },
        }),
      );
    });

    it('honors page + pageSize and reports the right meta', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(25);

      const result = await CircuitRecord.listPaginated({ page: 2, pageSize: 10 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }));
      expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
    });
  });

  describe('findById', () => {
    it('loads the provider and circuit type summaries like every other read', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullCircuit);
      const result = await CircuitRecord.findById('c-1');
      expect(result?.data.provider).toEqual({ id: 'p-1', name: 'Cogent' });
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'c-1', organizationId: orgId },
        include: summaryInclude,
      });
    });

    it('resolves null when the circuit is not visible', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(CircuitRecord.findById('c-1')).resolves.toBeNull();
    });
  });

  describe('findByIdOrThrow', () => {
    it('finds when the circuit belongs to the caller org', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullCircuit);
      const result = await CircuitRecord.findByIdOrThrow('c-1');
      expect(result.data.id).toBe('c-1');
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'c-1', organizationId: orgId },
        include: summaryInclude,
      });
    });

    it('throws NotFoundException when not in the caller org', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(CircuitRecord.findByIdOrThrow('c-1')).rejects.toThrow(NotFoundException);
    });

    it('cross-tenant isolation: a circuit owned by another tenant is invisible to the caller', async () => {
      const foreignCircuit = { ...fullCircuit, organizationId: 'other-tenant' };
      mockDelegate.findFirst.mockImplementation((args: { where: { organizationId?: string } }) =>
        Promise.resolve(args.where.organizationId === 'other-tenant' ? foreignCircuit : null),
      );

      await expect(CircuitRecord.findByIdOrThrow('c-1')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'c-1', organizationId: orgId },
        include: summaryInclude,
      });
    });
  });

  describe('create', () => {
    it('stamps organizationId from ctx', async () => {
      mockDelegate.create.mockResolvedValue(fullCircuit);

      await CircuitRecord.create({ cid: 'CKT-001', providerId: 'p-1', circuitTypeId: 'ct-1' });

      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          cid: 'CKT-001',
          providerId: 'p-1',
          circuitTypeId: 'ct-1',
          organizationId: orgId,
        }),
        include: summaryInclude,
      });
    });

    it('maps a duplicate circuit id to 409', async () => {
      mockDelegate.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
      );

      await expect(CircuitRecord.create({ cid: 'CKT-001', providerId: 'p-1', circuitTypeId: 'ct-1' })).rejects.toThrow(
        new ConflictException('Circuit ID must be unique'),
      );
    });
  });

  describe('updateById', () => {
    it('updates within the scoped org', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullCircuit);
      mockDelegate.update.mockResolvedValue({ ...fullCircuit, cid: 'CKT-002' });

      const result = await CircuitRecord.updateById('c-1', { cid: 'CKT-002' });

      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'c-1', organizationId: orgId },
        include: summaryInclude,
      });
      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'c-1', organizationId: orgId },
        data: { cid: 'CKT-002' },
        include: summaryInclude,
      });
      expect(result.data.cid).toBe('CKT-002');
    });

    it('maps a rename onto an existing circuit id to 409', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullCircuit);
      mockDelegate.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
      );

      await expect(CircuitRecord.updateById('c-1', { cid: 'CKT-002' })).rejects.toThrow(
        new ConflictException('Circuit ID must be unique'),
      );
    });

    it('drops any client-supplied organizationId from the update body', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullCircuit);
      mockDelegate.update.mockResolvedValue(fullCircuit);

      await CircuitRecord.updateById('c-1', {
        cid: 'CKT-002',
        organizationId: 'victim-org-uuid',
      } as Parameters<typeof CircuitRecord.updateById>[1]);

      const updateCall = mockDelegate.update.mock.calls[0][0];
      expect(updateCall.data).not.toHaveProperty('organizationId');
    });
  });

  describe('deleteById', () => {
    it('deletes within the scoped org and drops the circuit tag assignments', async () => {
      const tx = { tagAssignment: { deleteMany: vi.fn() }, circuit: mockDelegate };
      ActiveRecordRegistry.configureForTest(
        {
          circuit: mockDelegate,
          cableTermination: { findFirst: vi.fn().mockResolvedValue(null) },
          $transaction: vi.fn((callback: (client: typeof tx) => Promise<void>) => callback(tx)),
        },
        () => ({ organizationId: orgId, permissions: new Set(['network:read', 'network:delete']) }),
      );
      mockDelegate.findFirst.mockResolvedValue(fullCircuit);
      await CircuitRecord.deleteById('c-1');
      expect(tx.tagAssignment.deleteMany).toHaveBeenCalledWith({
        where: { objectType: TagObjectType.CIRCUIT, objectId: 'c-1' },
      });
      expect(mockDelegate.delete).toHaveBeenCalledWith({
        where: { id: 'c-1', organizationId: orgId },
      });
    });

    it('refuses to delete a circuit with a cable on one of its terminations', async () => {
      const cableTermination = { findFirst: vi.fn().mockResolvedValue({ id: 'end-1' }) };
      ActiveRecordRegistry.configureForTest({ circuit: mockDelegate, cableTermination }, () => ({
        organizationId: orgId,
        permissions: new Set(['network:read', 'network:delete']),
      }));
      const sideA = {
        id: 'ct-a',
        termSide: 'A',
        portSpeed: null,
        upstreamSpeed: null,
        xconnectId: null,
        description: null,
        circuitId: 'c-1',
        zoneId: null,
        zone: null,
        providerNetworkId: null,
        providerNetwork: null,
        createdAt: new Date(),
        updatedAt: new Date(),
        deletedAt: null,
      };
      mockDelegate.findFirst.mockResolvedValue({ ...fullCircuit, terminations: [sideA] });

      await expect(CircuitRecord.deleteById('c-1')).rejects.toThrow(ConflictException);
      expect(cableTermination.findFirst).toHaveBeenCalledWith({
        where: { terminationType: 'CIRCUIT_TERMINATION', terminationId: { in: ['ct-a'] }, cable: { deletedAt: null } },
        select: { id: true },
      });
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });
  });

  describe('countByCircuitTypeIds', () => {
    it('pins the count to the caller organization and maps each type to its circuits', async () => {
      mockDelegate.groupBy.mockResolvedValue([
        { circuitTypeId: 'ct-1', _count: { _all: 2 } },
        { circuitTypeId: 'ct-2', _count: { _all: 1 } },
      ]);

      const counts = await CircuitRecord.countByCircuitTypeIds(['ct-1', 'ct-2', 'ct-3']);

      expect(mockDelegate.groupBy).toHaveBeenCalledWith({
        by: ['circuitTypeId'],
        where: { circuitTypeId: { in: ['ct-1', 'ct-2', 'ct-3'] }, organizationId: orgId },
        _count: { _all: true },
      });
      expect([...counts]).toEqual([
        ['ct-1', 2],
        ['ct-2', 1],
      ]);
    });

    it('skips the query for an empty id list', async () => {
      await expect(CircuitRecord.countByCircuitTypeIds([])).resolves.toEqual(new Map());
      expect(mockDelegate.groupBy).not.toHaveBeenCalled();
    });
  });
});
