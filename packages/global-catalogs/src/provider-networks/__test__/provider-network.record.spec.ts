import { ConflictException, NotFoundException } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import { Prisma } from '@repo/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { operatorProviderNetworkPaginationConfig } from '../provider-network.pagination';
import { ProviderNetworkRecord } from '../provider-network.record';

const knownError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError(code, {
    code,
    clientVersion: 'test',
  });
const PROVIDER_INCLUDE = { provider: { select: { id: true, name: true } } };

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
  const mockProviderDelegate = { findUnique: vi.fn() };

  const fullNetwork = {
    id: 'pn-1',
    name: 'Cogent MPLS Backbone',
    description: null as string | null,
    comments: null as string | null,
    providerId: 'provider-1',
    provider: { id: 'provider-1', name: 'Cogent' },
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  };

  const fullProvider = {
    id: 'provider-1',
    name: 'Cogent',
    slug: 'cogent',
    description: null,
    comments: null,
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    updatedAt: new Date('2026-01-02T00:00:00.000Z'),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ providerNetwork: mockDelegate, provider: mockProviderDelegate }, null);
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
  });

  describe('listPaginated', () => {
    it('lists without a request context, with the provider summary, default sort and page size', async () => {
      mockDelegate.findMany.mockResolvedValue([fullNetwork]);
      mockDelegate.count.mockResolvedValue(1);

      const result = await ProviderNetworkRecord.listPaginated({});

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {},
          orderBy: [{ name: 'asc' }, { id: 'asc' }],
          skip: 0,
          take: 50,
          include: PROVIDER_INCLUDE,
        }),
      );
      expect(result.data[0]?.data).toEqual(fullNetwork);
      expect(result.meta).toEqual({
        page: 1,
        pageSize: 50,
        totalItems: 1,
        totalPages: 1,
      });
    });

    it('merges the providerId filter into the where', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await ProviderNetworkRecord.listPaginated({ providerId: 'provider-1' });

      expect(mockDelegate.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { AND: [{ providerId: 'provider-1' }] },
        }),
      );
    });

    it('searches name and description by default and takes the fields and page size of a given config', async () => {
      mockDelegate.findMany.mockResolvedValue([]);

      await ProviderNetworkRecord.listPaginated({ search: 'core' });
      await ProviderNetworkRecord.listPaginated({ search: 'core' }, operatorProviderNetworkPaginationConfig);

      const fieldsOf = (call: number) =>
        mockDelegate.findMany.mock.calls[call]?.[0].where.AND[0].OR.map(
          (term: Record<string, unknown>) => Object.keys(term)[0],
        );
      expect(fieldsOf(0)).toEqual(['name', 'description']);
      expect(fieldsOf(1)).toEqual(['name', 'description', 'comments']);
      expect(mockDelegate.findMany.mock.calls[1]?.[0].take).toBe(20);
    });
  });

  describe('findByIdOrThrow', () => {
    it('returns the record with its provider summary or throws 404', async () => {
      mockDelegate.findUnique.mockResolvedValueOnce(fullNetwork);
      await expect(ProviderNetworkRecord.findByIdOrThrow('pn-1')).resolves.toMatchObject({ data: fullNetwork });
      expect(mockDelegate.findUnique).toHaveBeenCalledWith({
        where: { id: 'pn-1' },
        include: PROVIDER_INCLUDE,
      });

      mockDelegate.findUnique.mockResolvedValueOnce(null);
      await expect(ProviderNetworkRecord.findByIdOrThrow('missing')).rejects.toThrow(NotFoundException);
    });
  });

  describe('createOne', () => {
    it('creates once the provider exists and the name is free for it', async () => {
      mockProviderDelegate.findUnique.mockResolvedValue(fullProvider);
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockResolvedValue(fullNetwork);

      const result = await ProviderNetworkRecord.createOne({
        name: 'Cogent MPLS Backbone',
        providerId: 'provider-1',
      });

      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: { providerId: 'provider-1', name: 'Cogent MPLS Backbone' },
        select: { id: true },
      });
      expect(mockDelegate.create).toHaveBeenCalledWith({
        data: { name: 'Cogent MPLS Backbone', providerId: 'provider-1' },
        include: PROVIDER_INCLUDE,
      });
      expect(result.data.id).toBe('pn-1');
    });

    it('refuses a missing provider with 404 before writing', async () => {
      mockProviderDelegate.findUnique.mockResolvedValue(null);

      await expect(ProviderNetworkRecord.createOne({ name: 'n', providerId: 'nope' })).rejects.toThrow(
        NotFoundException,
      );
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('refuses a name the provider already uses with 409 before writing', async () => {
      mockProviderDelegate.findUnique.mockResolvedValue(fullProvider);
      mockDelegate.findFirst.mockResolvedValue({
        ...fullNetwork,
        id: 'existing',
      });

      await expect(
        ProviderNetworkRecord.createOne({
          name: 'n',
          providerId: 'provider-1',
        }),
      ).rejects.toThrow('Provider network name must be unique per provider');
      expect(mockDelegate.create).not.toHaveBeenCalled();
    });

    it('maps a unique violation of a concurrent create to 409', async () => {
      mockProviderDelegate.findUnique.mockResolvedValue(fullProvider);
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.create.mockRejectedValue(knownError('P2002'));

      await expect(
        ProviderNetworkRecord.createOne({
          name: 'n',
          providerId: 'provider-1',
        }),
      ).rejects.toThrow(ConflictException);
    });
  });

  describe('updateById', () => {
    it('writes only the supplied fields and checks the name against the current provider', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullNetwork);
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockImplementation(({ data }) => Promise.resolve({ ...fullNetwork, ...data }));

      const result = await ProviderNetworkRecord.updateById('pn-1', {
        name: 'Renamed',
        comments: null,
      });

      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: {
          providerId: 'provider-1',
          name: 'Renamed',
          id: { not: 'pn-1' },
        },
        select: { id: true },
      });
      expect(mockDelegate.update).toHaveBeenCalledWith({
        where: { id: 'pn-1' },
        data: { name: 'Renamed', comments: null },
        include: PROVIDER_INCLUDE,
      });
      expect(result.data.name).toBe('Renamed');
    });

    it('refuses a name that a sibling of the provider holds', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullNetwork);
      mockDelegate.findFirst.mockResolvedValue({ id: 'other' });

      await expect(ProviderNetworkRecord.updateById('pn-1', { name: 'Taken' })).rejects.toThrow(ConflictException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('moves the network after checking the new provider exists and the name is free there', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullNetwork);
      mockProviderDelegate.findUnique.mockResolvedValue({
        ...fullProvider,
        id: 'provider-2',
      });
      mockDelegate.findFirst.mockResolvedValue(null);
      mockDelegate.update.mockResolvedValue({
        ...fullNetwork,
        providerId: 'provider-2',
      });

      await ProviderNetworkRecord.updateById('pn-1', {
        providerId: 'provider-2',
      });

      expect(mockDelegate.findFirst).toHaveBeenCalledWith({
        where: {
          providerId: 'provider-2',
          name: 'Cogent MPLS Backbone',
          id: { not: 'pn-1' },
        },
        select: { id: true },
      });
      expect(mockDelegate.update).toHaveBeenCalledWith(expect.objectContaining({ data: { providerId: 'provider-2' } }));
    });

    it('refuses a move to a missing provider', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullNetwork);
      mockProviderDelegate.findUnique.mockResolvedValue(null);

      await expect(ProviderNetworkRecord.updateById('pn-1', { providerId: 'nope' })).rejects.toThrow(NotFoundException);
      expect(mockDelegate.update).not.toHaveBeenCalled();
    });

    it('throws 404 for a missing network', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);

      await expect(ProviderNetworkRecord.updateById('missing', { name: 'x' })).rejects.toThrow(NotFoundException);
    });
  });

  describe('deleteById', () => {
    it('deletes the network and returns it', async () => {
      mockDelegate.findUnique.mockResolvedValue(fullNetwork);

      await expect(ProviderNetworkRecord.deleteById('pn-1')).resolves.toMatchObject({ data: fullNetwork });
      expect(mockDelegate.delete).toHaveBeenCalledWith({
        where: { id: 'pn-1' },
      });
    });

    it('throws 404 for a missing network', async () => {
      mockDelegate.findUnique.mockResolvedValue(null);

      await expect(ProviderNetworkRecord.deleteById('missing')).rejects.toThrow(NotFoundException);
      expect(mockDelegate.delete).not.toHaveBeenCalled();
    });
  });
});
