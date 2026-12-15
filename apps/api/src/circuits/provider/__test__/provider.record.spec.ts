import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry, TenantContextRequiredError } from '@repo/active-record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderRecord } from '../provider.record';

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

  const fullProvider = {
    id: 'p-1',
    name: 'Cogent',
    slug: 'cogent',
    description: 'Cogent Communications',
    comments: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const countInclude = {
    _count: { select: { circuits: { where: { organizationId: 'org-1' } }, networks: true } },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ provider: mockDelegate }, () => ({
      organizationId: 'org-1',
      system: true,
    }));
  });

  afterEach(() => vi.clearAllMocks());

  describe('listPaginated', () => {
    it('applies default sort + page size to both findMany and count', async () => {
      mockDelegate.findMany.mockResolvedValue([fullProvider]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await ProviderRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {}, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 0, take: 50 }),
      );
      expect(mockDelegate.count).toHaveBeenCalledWith({ where: {} });
      expect(result.data).toHaveLength(1);
      expect(result.data[0].data.id).toBe('p-1');
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('scopes the circuit count to the caller org and counts every network', async () => {
      mockDelegate.findMany.mockResolvedValue([{ ...fullProvider, _count: { circuits: 3, networks: 1 } }]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await ProviderRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ include: countInclude }));
      expect(result.data[0].data._count).toEqual({ circuits: 3, networks: 1 });
    });

    it('fails closed without a request context', async () => {
      ActiveRecordRegistry.configureForTest({ provider: mockDelegate }, null);

      await expect(ProviderRecord.listPaginated({})).rejects.toThrow(TenantContextRequiredError);
      expect(mockDelegate.findMany).not.toHaveBeenCalled();
    });

    it('translates `search` into OR across name and slug with case-insensitive contains', async () => {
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

    it('honors page + pageSize and reports the right meta', async () => {
      mockDelegate.findMany.mockResolvedValue([]);
      mockDelegate.count.mockResolvedValue(25);

      const result = await ProviderRecord.listPaginated({ page: 2, pageSize: 10 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }));
      expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
    });
  });

  it('finds by id or throws', async () => {
    mockDelegate.findFirst.mockResolvedValueOnce(fullProvider);
    const found = await ProviderRecord.findByIdOrThrow('p-1');
    expect(found.data.id).toBe('p-1');
    expect(mockDelegate.findFirst).toHaveBeenCalledWith({ where: { id: 'p-1' }, include: countInclude });

    mockDelegate.findFirst.mockResolvedValueOnce(null);
    await expect(ProviderRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
  });

  it('creates with unique slug', async () => {
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.create.mockResolvedValue(fullProvider);

    const result = await ProviderRecord.createOne({ name: 'Cogent', slug: 'cogent' });

    expect(mockDelegate.create).toHaveBeenCalledWith({
      data: { name: 'Cogent', slug: 'cogent' },
    });
    expect(result.data.id).toBe('p-1');
  });

  it('rejects duplicate slug on create', async () => {
    mockDelegate.findFirst.mockResolvedValue({ id: 'existing' });
    await expect(ProviderRecord.createOne({ name: 'Cogent', slug: 'cogent' })).rejects.toThrow(ConflictException);
    expect(mockDelegate.create).not.toHaveBeenCalled();
  });

  it('updates a provider', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullProvider);
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.update.mockResolvedValue({ ...fullProvider, name: 'Cogent Renamed' });

    const result = await ProviderRecord.updateById('p-1', { name: 'Cogent Renamed' });
    expect(result.data.name).toBe('Cogent Renamed');
  });

  it('rejects update when slug collides with a different record', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullProvider);
    mockDelegate.findFirst.mockResolvedValue({ id: 'other' });

    await expect(ProviderRecord.updateById('p-1', { slug: 'cogent' })).rejects.toThrow(ConflictException);
  });

  it('throws NotFoundException updating missing record', async () => {
    mockDelegate.findUnique.mockResolvedValue(null);
    await expect(ProviderRecord.updateById('missing', { name: 'x' })).rejects.toThrow(NotFoundException);
  });

  it('deletes a provider', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullProvider);
    await ProviderRecord.deleteById('p-1');
    expect(mockDelegate.delete).toHaveBeenCalledWith({ where: { id: 'p-1' } });
  });

  it('throws NotFoundException deleting missing record', async () => {
    mockDelegate.findUnique.mockResolvedValue(null);
    await expect(ProviderRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
  });
});
