import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { operatorProviderPaginationConfig } from '../provider.pagination';
import { ProviderRecord } from '../provider.record';

const knownError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError(code, {
    code,
    clientVersion: 'test',
  });

describe('ProviderRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };
  const mockCircuit = { count: vi.fn() };
  const mockNetwork = { count: vi.fn() };

  const fullProvider = {
    id: 'p-1',
    name: 'Cogent',
    slug: 'cogent',
    description: 'Cogent Communications' as string | null,
    comments: null as string | null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest(
      {
        provider: mockDelegate,
        circuit: mockCircuit,
        providerNetwork: mockNetwork,
      },
      null,
    );
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
  });

  describe('listPaginated', () => {
    it('lists without a request context, with the default sort and page size and no include', async () => {
      mockDelegate.findMany.mockResolvedValue([fullProvider]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await ProviderRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {},
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          skip: 0,
          take: 50,
        }),
      );
      expect(mockDelegate.findMany.mock.calls[0]?.[0].include).toBeUndefined();
      expect(result.data[0]?.data).toEqual(fullProvider);
      expect(result.meta).toEqual({
        page: 1,
        pageSize: 50,
        totalItems: 1,
        totalPages: 1,
      });
    });

    it('searches name and slug case-insensitively by default', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await ProviderRecord.listPaginated({ search: 'cog' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              {
                OR: [
                  { name: { contains: 'cog', mode: 'insensitive' } },
                  { slug: { contains: 'cog', mode: 'insensitive' } },
                ],
              },
            ],
          },
        }),
      );
    });

    it('takes the search fields and page size of the config it is given', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await ProviderRecord.listPaginated({ search: 'x' }, operatorProviderPaginationConfig);

      const call = mockDelegate.findMany.mock.calls[0]?.[0];
      expect(call.take).toBe(20);
      expect(call.where.AND[0].OR.map((term: Record<string, unknown>) => Object.keys(term)[0])).toEqual([
        'name',
        'slug',
        'description',
        'comments',
      ]);
    });
  });

  describe('findByIdOrThrow', () => {
    it('returns the record or throws 404', async () => {
      mockDelegate.findUnique.mockResolvedValueOnce(fullProvider);
      await expect(ProviderRecord.findByIdOrThrow('p-1')).resolves.toMatchObject({ data: fullProvider });

      mockDelegate.findUnique.mockResolvedValueOnce(null);
      await expect(ProviderRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('createOne', () => {
    it('creates with only the given fields once the slug is free', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue(fullProvider);

      const result = await ProviderRecord.createOne({
        name: 'Cogent',
        slug: 'cogent',
      });

      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: { name: 'Cogent', slug: 'cogent' },
      });
      expect(result.data.id).toBe('p-1');
    });

    it('refuses a taken slug with 409 before writing', async () => {
      mockDelegate.findFirst.mockResolvedValue({
        ...fullProvider,
        id: 'other',
      });

      await expect(ProviderRecord.createOne({ name: 'X', slug: 'cogent' })).rejects.toThrow(
        'Provider slug must be unique',
      );
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('maps a unique violation of a concurrent create to 409', async () => {
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockRejectedValue(knownError('P2002'));

      await expect(ProviderRecord.createOne({ name: 'X', slug: 'cogent' })).rejects.toThrow(ConflictException);
    });
  });

  describe('updateById', () => {
    it('writes only the supplied fields', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullProvider);
      mockDelegate.update.mockImplementation(({ data }) => Promise.resolve({ ...fullProvider, ...data }));

      const result = await ProviderRecord.updateById('p-1', {
        name: 'Cogent Renamed',
        comments: null,
      });

      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'p-1' },
        data: { name: 'Cogent Renamed', comments: null },
      });
      expect(result.data).toMatchObject({
        name: 'Cogent Renamed',
        comments: null,
        slug: 'cogent',
      });
    });

    it('saves an unchanged legacy slug but refuses a changed one that is not kebab-case', async () => {
      mockDelegate.findUnique.mockResolvedValue({
        ...fullProvider,
        slug: 'Legacy_Slug',
      });
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockImplementation(({ data }) =>
        Promise.resolve({ ...fullProvider, slug: 'Legacy_Slug', ...data }),
      );

      await expect(
        ProviderRecord.updateById('p-1', {
          slug: 'Legacy_Slug',
          name: 'Renamed',
        }),
      ).resolves.toMatchObject({
        data: { slug: 'Legacy_Slug', name: 'Renamed' },
      });

      mockDelegate.update.mockClear();
      mockDelegate.findFirst.mockClear();
      await expect(ProviderRecord.updateById('p-1', { slug: 'Other_Slug' })).rejects.toThrow(BadRequestException);
      expect(mockDelegate.findFirst).not.toHaveBeenCalled();
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('refuses a slug that another provider holds', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullProvider);
      mockDelegate.findFirst.mockResolvedValue({
        ...fullProvider,
        id: 'other',
        slug: 'zayo',
      });

      await expect(ProviderRecord.updateById('p-1', { slug: 'zayo' })).rejects.toThrow(ConflictException);
      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { slug: 'zayo', id: { not: 'p-1' } },
      });
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('throws 404 for a missing provider', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);

      await expect(ProviderRecord.updateById('missing', { name: 'x' })).rejects.toThrow(NotFoundException);
    });
  });

  describe('deleteById', () => {
    it('deletes a provider that no circuit or network uses', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullProvider);
      mockCircuit.count.mockResolvedValue(0);
      mockNetwork.count.mockResolvedValue(0);

      await expect(ProviderRecord.deleteById('p-1')).resolves.toMatchObject({
        data: fullProvider,
      });

      expect(mockCircuit.count).toHaveBeenCalledWith({
        where: { providerId: 'p-1' },
      });
      expect(mockNetwork.count).toHaveBeenCalledWith({
        where: { providerId: 'p-1' },
      });
      expect(mockDelegate.delete).toHaveBeenCalledWith({
        where: { id: 'p-1' },
      });
    });

    it.each([
      ['a circuit of any tenant', 2, 0],
      ['a provider network', 0, 1],
    ])('refuses with 409 while %s still points at the provider', async (_label, circuits, networks) => {
      mockDelegate.findUnique.mockResolvedValue(fullProvider);
      mockCircuit.count.mockResolvedValue(circuits);
      mockNetwork.count.mockResolvedValue(networks);

      await expect(ProviderRecord.deleteById('p-1')).rejects.toThrow(
        new ConflictException('Cannot delete a provider that is referenced by circuits or provider networks'),
      );
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });

    it('maps the foreign key refusal of a circuit added after the count to 409', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullProvider);
      mockCircuit.count.mockResolvedValue(0);
      mockNetwork.count.mockResolvedValue(0);
      mockDelegate.delete.mockRejectedValue(knownError('P2003'));

      await expect(ProviderRecord.deleteById('p-1')).rejects.toThrow(ConflictException);
    });

    it('throws 404 without counting for a missing provider', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);

      await expect(ProviderRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
      expect(mockCircuit.count).not.toHaveBeenCalled();
    });
  });
});
