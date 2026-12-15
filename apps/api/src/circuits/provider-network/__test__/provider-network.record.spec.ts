import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderNetworkRecord } from '../provider-network.record';

describe('ProviderNetworkRecord', () => {
  const mockDelegate = {
    findMany: vi.fn(),
    findFirst: vi.fn(),
    findUnique: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    count: vi.fn(),
  };

  const mockProviderDelegate = {
    findFirst: vi.fn(),
  };

  const mockTerminationDelegate = { groupBy: vi.fn() };

  const fullNetwork = {
    id: 'pn-1',
    name: 'Cogent MPLS Backbone',
    description: null,
    comments: null,
    providerId: 'provider-1',
    provider: { id: 'provider-1', name: 'Cogent' },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  const fullProvider = {
    id: 'provider-1',
    name: 'Cogent',
    slug: 'cogent',
    description: null,
    comments: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest(
      { providerNetwork: mockDelegate, provider: mockProviderDelegate, circuitTermination: mockTerminationDelegate },
      () => ({
        organizationId: 'org-1',
        system: true,
      }),
    );
  });

  afterEach(() => vi.clearAllMocks());

  describe('listPaginated', () => {
    it('applies default sort + page size to both findMany and count', async () => {
      mockDelegate.findMany.mockResolvedValue([fullNetwork]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await ProviderNetworkRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: {}, orderBy: [{ name: 'asc' }, { id: 'asc' }], skip: 0, take: 50 }),
      );
      expect(mockDelegate.count).toHaveBeenCalledWith({ where: {} });
      expect(result.data).toHaveLength(1);
      expect(result.data[0].data.id).toBe('pn-1');
      expect(result.meta).toEqual({ page: 1, pageSize: 50, totalItems: 1, totalPages: 1 });
    });

    it('merges the providerId filter into where', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await ProviderNetworkRecord.listPaginated({ providerId: 'provider-1' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { AND: [{ providerId: 'provider-1' }] } }),
      );
    });

    it('translates `search` into OR across name and description with case-insensitive contains', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await ProviderNetworkRecord.listPaginated({ search: 'core' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              {
                OR: [
                  { name: { contains: 'core', mode: 'insensitive' } },
                  { description: { contains: 'core', mode: 'insensitive' } },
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

      const result = await ProviderNetworkRecord.listPaginated({ page: 2, pageSize: 10 });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 10 }));
      expect(result.meta).toEqual({ page: 2, pageSize: 10, totalItems: 25, totalPages: 3 });
    });
  });

  it('finds by id or throws', async () => {
    mockDelegate.findFirst.mockResolvedValueOnce(fullNetwork);
    const found = await ProviderNetworkRecord.findByIdOrThrow('pn-1');
    expect(found.data.id).toBe('pn-1');

    mockDelegate.findFirst.mockResolvedValueOnce(null);
    await expect(ProviderNetworkRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
  });

  it('creates a network when provider exists and name is unique', async () => {
    mockProviderDelegate.findFirst.mockResolvedValue(fullProvider);
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.create.mockResolvedValue(fullNetwork);

    const result = await ProviderNetworkRecord.createOne({
      name: 'Cogent MPLS Backbone',
      providerId: 'provider-1',
    });

    expect(mockDelegate.create).toHaveBeenCalledWith({
      data: { name: 'Cogent MPLS Backbone', providerId: 'provider-1' },
      include: { provider: { select: { id: true, name: true } } },
    });
    expect(result.data.id).toBe('pn-1');
  });

  it('rejects create when the referenced provider is missing', async () => {
    mockProviderDelegate.findFirst.mockResolvedValue(null);
    await expect(ProviderNetworkRecord.createOne({ name: 'n', providerId: 'nope' })).rejects.toThrow(NotFoundException);
    expect(mockDelegate.create).not.toHaveBeenCalled();
  });

  it('rejects duplicate name within the same provider', async () => {
    mockProviderDelegate.findFirst.mockResolvedValue(fullProvider);
    mockDelegate.findFirst.mockResolvedValue({ id: 'existing' });

    await expect(ProviderNetworkRecord.createOne({ name: 'n', providerId: 'provider-1' })).rejects.toThrow(
      ConflictException,
    );
    expect(mockDelegate.create).not.toHaveBeenCalled();
  });

  it('updates a network', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullNetwork);
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.update.mockResolvedValue({ ...fullNetwork, name: 'Renamed' });

    const result = await ProviderNetworkRecord.updateById('pn-1', { name: 'Renamed' });
    expect(result.data.name).toBe('Renamed');
  });

  it('scopes the update name-uniqueness check to the existing providerId', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullNetwork);
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.update.mockResolvedValue(fullNetwork);

    await ProviderNetworkRecord.updateById('pn-1', { name: 'NewName' });

    expect(mockDelegate.findFirst).toHaveBeenCalledWith({
      where: { providerId: 'provider-1', name: 'NewName', id: { not: 'pn-1' } },
    });
  });

  it('rejects update when a sibling in the same provider has the new name', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullNetwork);
    mockDelegate.findFirst.mockResolvedValue({ id: 'other' });

    await expect(ProviderNetworkRecord.updateById('pn-1', { name: 'NewName' })).rejects.toThrow(ConflictException);
  });

  it('moves a network to another provider after checking it exists and the name is free there', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullNetwork);
    mockProviderDelegate.findFirst.mockResolvedValue({ ...fullProvider, id: 'provider-2' });
    mockDelegate.findFirst.mockResolvedValue(null);
    mockDelegate.update.mockResolvedValue({ ...fullNetwork, providerId: 'provider-2' });

    await ProviderNetworkRecord.updateById('pn-1', { providerId: 'provider-2' });

    expect(mockDelegate.findFirst).toHaveBeenCalledWith({
      where: { providerId: 'provider-2', name: 'Cogent MPLS Backbone', id: { not: 'pn-1' } },
    });
    expect(mockDelegate.update).toHaveBeenCalledWith(expect.objectContaining({ data: { providerId: 'provider-2' } }));
  });

  it('rejects a move to a missing provider', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullNetwork);
    mockProviderDelegate.findFirst.mockResolvedValue(null);

    await expect(ProviderNetworkRecord.updateById('pn-1', { providerId: 'nope' })).rejects.toThrow(NotFoundException);
    expect(mockDelegate.update).not.toHaveBeenCalled();
  });

  describe('circuitCounts', () => {
    it('counts each circuit once per network and scopes circuits to the caller organization', async () => {
      mockTerminationDelegate.groupBy.mockResolvedValue([
        { providerNetworkId: 'pn-1', circuitId: 'c-1' },
        { providerNetworkId: 'pn-1', circuitId: 'c-2' },
        { providerNetworkId: 'pn-2', circuitId: 'c-1' },
      ]);
      ActiveRecordRegistry.configureForTest({ circuitTermination: mockTerminationDelegate }, () => ({
        organizationId: 'org-1',
        permissions: new Set(['network:read']),
      }));

      const counts = await ProviderNetworkRecord.circuitCounts(['pn-1', 'pn-2', 'pn-3']);

      expect(counts).toEqual(
        new Map([
          ['pn-1', 2],
          ['pn-2', 1],
        ]),
      );
      expect(mockTerminationDelegate.groupBy).toHaveBeenCalledWith({
        by: ['providerNetworkId', 'circuitId'],
        where: { providerNetworkId: { in: ['pn-1', 'pn-2', 'pn-3'] }, circuit: { organizationId: 'org-1' } },
      });
    });

    it('skips the query for an empty page', async () => {
      await expect(ProviderNetworkRecord.circuitCounts([])).resolves.toEqual(new Map());
      expect(mockTerminationDelegate.groupBy).not.toHaveBeenCalled();
    });
  });

  it('throws NotFoundException updating missing record', async () => {
    mockDelegate.findUnique.mockResolvedValue(null);
    await expect(ProviderNetworkRecord.updateById('missing', { name: 'x' })).rejects.toThrow(NotFoundException);
  });

  it('deletes a network', async () => {
    mockDelegate.findUnique.mockResolvedValue(fullNetwork);
    await ProviderNetworkRecord.deleteById('pn-1');
    expect(mockDelegate.delete).toHaveBeenCalledWith({ where: { id: 'pn-1' } });
  });

  it('throws NotFoundException deleting missing record', async () => {
    mockDelegate.findUnique.mockResolvedValue(null);
    await expect(ProviderNetworkRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
  });
});
