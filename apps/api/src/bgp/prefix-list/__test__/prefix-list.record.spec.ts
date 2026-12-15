import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrefixListRecord, prefixListInclude } from '../prefix-list.record';

describe('PrefixListRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };

  const orgId = 'org-1';

  const fullList = {
    id: 'pl-1',
    name: 'customer-prefixes',
    description: null,
    family: 'ipv4',
    organizationId: orgId,
    organization: { id: orgId, name: 'Hydra Host' },
    rules: [
      {
        id: 'plr-1',
        action: 'permit',
        prefix: '10.0.0.0/8',
        ge: 24,
        le: 32,
        sequence: 10,
        prefixListId: 'pl-1',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const { rules: _rules, ...listFields } = fullList;
  const listRow = { ...listFields, _count: { rules: 1 } };

  const mockSessionDelegate = { count: vi.fn().mockResolvedValue(0) };
  const mockExecuteRaw = vi.fn();
  const mockClient = {
    prefixList: mockDelegate,
    bgpSession: mockSessionDelegate,
    $executeRaw: mockExecuteRaw,
    $transaction: (fn: (tx: unknown) => unknown) => fn(mockClient),
  };

  beforeEach(() => {
    vi.resetAllMocks();
    mockSessionDelegate.count.mockResolvedValue(0);
    ActiveRecordRegistry.configureForTest(mockClient, () => ({
      organizationId: orgId,
      permissions: new Set(['network:read', 'network:create', 'network:update', 'network:delete']),
    }));
  });

  afterEach(() => vi.resetAllMocks());

  describe('listPaginated', () => {
    it('applies default sort + page size + scoped where to both findMany and count', async () => {
      mockDelegate.findMany.mockResolvedValue([listRow]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await PrefixListRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: orgId },
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          skip: 0,
          take: 50,
        }),
      );
      expect(mockDelegate.count).toHaveBeenCalledWith({ where: { organizationId: orgId } });
      expect(result.data).toHaveLength(1);
      expect(result.data[0].id).toBe('pl-1');
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('includes the organization summary and a rule count instead of the rules', async () => {
      mockDelegate.findMany.mockResolvedValue([listRow]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await PrefixListRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: { organization: prefixListInclude.organization, _count: { select: { rules: true } } },
        }),
      );
      expect(result.data[0]._count.rules).toBe(1);
      expect(result.data[0]).not.toHaveProperty('rules');
    });

    it('merges the family filter into the scoped where', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await PrefixListRecord.listPaginated({ family: 'ipv6' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: orgId, AND: [{ family: 'ipv6' }] },
        }),
      );
    });

    it('reads the family pill', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await PrefixListRecord.listPaginated({ filters: 'family:eq:IPv4' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: orgId, AND: [{ family: { equals: 'IPv4', mode: 'insensitive' } }] },
        }),
      );
    });

    it('translates `search` into OR across name and description with case-insensitive contains', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await PrefixListRecord.listPaginated({ search: 'transit' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgId,
            AND: [
              {
                OR: [
                  { name: { contains: 'transit', mode: 'insensitive' } },
                  { description: { contains: 'transit', mode: 'insensitive' } },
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

      const result = await PrefixListRecord.listPaginated({ page: 2, pageSize: 10 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }));
      expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
    });

    it('parses sort and appends the default tie-breaker', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await PrefixListRecord.listPaginated({ sort: 'family:desc' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ family: 'desc' }, { name: 'asc' }, { id: 'asc' }] }),
      );
    });

    it('falls back to default sort when the sort param references an unknown field', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await PrefixListRecord.listPaginated({ sort: 'description:asc' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ orderBy: [{ name: 'asc' }, { id: 'asc' }] }),
      );
    });
  });

  describe('findByIdOrThrow', () => {
    it('scopes by ctx org', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullList);
      const r = await PrefixListRecord.findByIdOrThrow('pl-1');
      expect(r.data.id).toBe('pl-1');
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'pl-1', organizationId: orgId },
        include: prefixListInclude,
      });
    });

    it('throws NotFoundException when not found in the caller org', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      await expect(PrefixListRecord.findByIdOrThrow('pl-1')).rejects.toThrow(NotFoundException);
    });

    it('cross-tenant isolation: a prefix list owned by another tenant is invisible to the caller', async () => {
      const foreignList = { ...fullList, organizationId: 'other-tenant' };
      mockDelegate.findFirst.mockImplementation((args: { where: { organizationId?: string } }) =>
        Promise.resolve(args.where.organizationId === 'other-tenant' ? foreignList : null),
      );

      await expect(PrefixListRecord.findByIdOrThrow('pl-1')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { id: 'pl-1', organizationId: orgId },
        include: prefixListInclude,
      });
    });
  });

  describe('create', () => {
    it('stamps organizationId from ctx', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue(fullList);

      await PrefixListRecord.create({ name: 'x', family: 'ipv4' });

      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: { name: 'x', family: 'ipv4', organizationId: orgId },
        include: prefixListInclude,
      });
    });

    it('rejects duplicate name in the same org', async () => {
      mockDelegate.findFirst.mockResolvedValue({ id: 'existing' });
      await expect(PrefixListRecord.create({ name: 'x' })).rejects.toThrow(ConflictException);
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });
  });

  describe('updateById', () => {
    it('updates within the scoped org', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullList).mockResolvedValueOnce(null);
      mockDelegate.update.mockResolvedValue({ ...fullList, name: 'renamed' });

      const r = await PrefixListRecord.updateById('pl-1', { name: 'renamed' });
      expect(r.data.name).toBe('renamed');
      expect(mockDelegate.findFirst).toHaveBeenNthCalledWith(1, {
        where: { id: 'pl-1', organizationId: orgId },
        include: prefixListInclude,
      });
      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'pl-1', organizationId: orgId },
        data: { name: 'renamed' },
        include: prefixListInclude,
      });
    });

    it('takes the rules lock on the list before reading it for the family check', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce({ ...fullList, family: null });
      mockDelegate.update.mockResolvedValue(fullList);

      await PrefixListRecord.updateById('pl-1', { family: 'ipv4' });

      expect(mockExecuteRaw).toHaveBeenCalledTimes(1);
      expect(mockExecuteRaw.mock.calls[0][1]).toBe('prefix-list-rules:pl-1');
      expect(mockExecuteRaw.mock.invocationCallOrder[0]).toBeLessThan(
        mockDelegate.findFirst.mock.invocationCallOrder[0],
      );
    });

    it('rejects a family change that an existing rule does not fit', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullList);

      await expect(PrefixListRecord.updateById('pl-1', { family: 'ipv6' })).rejects.toThrow(BadRequestException);
      await expect(PrefixListRecord.updateById('pl-1', { family: 'ipv6' })).rejects.toThrow(/rule 10/);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('allows a family change when every rule fits', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce({ ...fullList, family: null });
      mockDelegate.update.mockResolvedValue(fullList);

      await PrefixListRecord.updateById('pl-1', { family: 'ipv4' });

      expect(mockDelegate.update).toHaveBeenCalledWith(expect.objectContaining({ data: { family: 'ipv4' } }));
    });

    it('drops any client-supplied organizationId from the update body', async () => {
      mockDelegate.findFirst.mockResolvedValueOnce(fullList).mockResolvedValueOnce(null);
      mockDelegate.update.mockResolvedValue(fullList);

      await PrefixListRecord.updateById('pl-1', {
        name: 'renamed',
        organizationId: 'victim-org-uuid',
      } as Parameters<typeof PrefixListRecord.updateById>[1]);

      const updateCall = mockDelegate.update.mock.calls[0][0];
      expect(updateCall.data).not.toHaveProperty('organizationId');
    });
  });

  describe('deleteById', () => {
    it('deletes within the scoped org when no sessions reference it', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullList);
      mockSessionDelegate.count.mockResolvedValue(0);
      await PrefixListRecord.deleteById('pl-1');
      expect(mockDelegate.delete).toHaveBeenCalledWith({
        where: { id: 'pl-1', organizationId: orgId },
      });
    });

    it('throws ConflictException when BGP sessions reference the list on either side', async () => {
      mockDelegate.findFirst.mockResolvedValue(fullList);
      mockSessionDelegate.count.mockResolvedValue(2);

      await expect(PrefixListRecord.deleteById('pl-1')).rejects.toThrow(ConflictException);
      await expect(PrefixListRecord.deleteById('pl-1')).rejects.toThrow(/in use by 2 BGP sessions/);
      expect(mockSessionDelegate.count).toHaveBeenCalledWith({
        where: { OR: [{ prefixListInId: 'pl-1' }, { prefixListOutId: 'pl-1' }] },
      });
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });
  });
});
