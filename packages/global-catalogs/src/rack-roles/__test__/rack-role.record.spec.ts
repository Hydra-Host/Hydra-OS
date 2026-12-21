import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RackRoleRecord } from '../rack-role.record';

describe('RackRoleRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };

  const fullRole = {
    id: 'role-1',
    name: 'Compute',
    slug: 'compute',
    color: null as string | null,
    description: null as string | null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ dcimRackRole: mockDelegate }, null);
  });

  afterEach(() => vi.clearAllMocks());

  describe('listPaginated', () => {
    it('applies default sort + page size to both findMany and count', async () => {
      mockDelegate.findMany.mockResolvedValue([fullRole]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await RackRoleRecord.listPaginated({ page: 1 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {}, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 0, take: 50 }),
      );
      expect(mockDelegate.count).toHaveBeenCalledWith({ where: {} });
      expect(result.data).toHaveLength(1);
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('translates `search` into OR across name and slug with case-insensitive contains', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(0);

      await RackRoleRecord.listPaginated({ page: 1, search: 'comp' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              {
                OR: [
                  { name: { contains: 'comp', mode: 'insensitive' } },
                  { slug: { contains: 'comp', mode: 'insensitive' } },
                ],
              },
            ],
          },
        }),
      );
    });
  });

  describe('findByIdOrThrow', () => {
    it('404s when missing', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);
      await expect(RackRoleRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('createOne', () => {
    it('creates a role with a unique slug', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue(fullRole);

      const result = await RackRoleRecord.createOne({ name: 'Compute', slug: 'compute' });

      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: { name: 'Compute', slug: 'compute', color: undefined, description: undefined },
      });
      expect(result.data.slug).toBe('compute');
    });

    it('rejects a duplicate slug', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullRole);

      await expect(RackRoleRecord.createOne({ name: 'Compute', slug: 'compute' })).rejects.toThrow(ConflictException);
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });
  });

  describe('unique-index races', () => {
    const violation = () => new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' });

    it('maps a create race to 409', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockRejectedValue(violation());

      await expect(RackRoleRecord.createOne({ name: 'Compute', slug: 'compute' })).rejects.toThrow(ConflictException);
    });

    it('maps an update race to 409', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullRole);
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockRejectedValue(violation());

      await expect(RackRoleRecord.updateById('role-1', { slug: 'network' })).rejects.toThrow(ConflictException);
    });
  });

  describe('updateById', () => {
    it('updates fields and re-checks slug uniqueness', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullRole);
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockResolvedValue({ ...fullRole, slug: 'compute-2' });

      const result = await RackRoleRecord.updateById('role-1', { slug: 'compute-2' });

      expect(mockDelegate.update).toHaveBeenCalledWith({ where: { id: 'role-1' }, data: { slug: 'compute-2' } });
      expect(result.data.slug).toBe('compute-2');
    });
  });

  describe('deleteById', () => {
    const txRole = { findUnique: vi.fn(), delete: vi.fn() };
    const rack = { count: vi.fn() };
    const tx = { dcimRackRole: txRole, rack, $executeRaw: vi.fn() };
    const firstCall = (fn: { mock: { invocationCallOrder: number[] } }) =>
      fn.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY;

    beforeEach(() => {
      vi.spyOn(ActiveRecordRegistry, 'transaction').mockImplementation((fn) => fn(tx as never));
    });

    afterEach(() => vi.restoreAllMocks());

    it('locks the role row first, then reads, counts and deletes on the same transaction', async () => {
      txRole.findUnique.mockResolvedValue(fullRole);
      rack.count.mockResolvedValue(0);
      txRole.delete.mockResolvedValue(fullRole);

      const result = await RackRoleRecord.deleteById('role-1');

      expect(tx.$executeRaw.mock.calls[0]?.[0].join('?')).toBe('SELECT id FROM "DcimRackRole" WHERE id = ? FOR UPDATE');
      expect(tx.$executeRaw.mock.calls[0]?.[1]).toBe('role-1');
      expect(firstCall(tx.$executeRaw)).toBeLessThan(firstCall(txRole.findUnique));
      expect(firstCall(tx.$executeRaw)).toBeLessThan(firstCall(rack.count));
      expect(rack.count).toHaveBeenCalledWith({ where: { roleId: 'role-1', deletedAt: null } });
      expect(txRole.delete).toHaveBeenCalledWith({ where: { id: 'role-1' } });
      expect(mockDelegate.findUnique).not.toHaveBeenCalled();
      expect(mockDelegate.delete).not.toHaveBeenCalled();
      expect(result.data.name).toBe('Compute');
    });

    it('refuses with 409 while racks of any tenant still use the role', async () => {
      txRole.findUnique.mockResolvedValue(fullRole);
      rack.count.mockResolvedValue(3);

      const refusal = RackRoleRecord.deleteById('role-1');

      await expect(refusal).rejects.toThrow(ConflictException);
      await expect(refusal).rejects.toThrow('Cannot delete rack role: 3 rack(s) use it; reassign them first');
      expect(rack.count).toHaveBeenCalledWith({ where: { roleId: 'role-1', deletedAt: null } });
      expect(txRole.delete).not.toHaveBeenCalled();
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });

    it('404s for an unknown role without counting racks', async () => {
      txRole.findUnique.mockResolvedValue(null);

      await expect(RackRoleRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
      expect(rack.count).not.toHaveBeenCalled();
      expect(txRole.delete).not.toHaveBeenCalled();
    });
  });
});
