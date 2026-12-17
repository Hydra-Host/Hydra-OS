import { ProviderRecord } from '@repo/global-catalogs';
import type { ContextService } from 'src/common/context/context.service';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as providerCounts from '../../provider-counts';
import { ProviderService } from '../provider.service';

const row = {
  id: 'p-1',
  name: 'Cogent',
  slug: 'cogent',
  description: 'Cogent Communications',
  comments: null,
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
};

const meta = { page: 2, pageSize: 25, totalItems: 51, totalPages: 3 };

const build = () => new ProviderService({ requireInstanceOperator: vi.fn() } as unknown as ContextService);

const countsFor = (circuits: [string, number][], networks: [string, number][]) =>
  vi
    .spyOn(providerCounts, 'providerCountsForCaller')
    .mockResolvedValue({ circuits: new Map(circuits), networks: new Map(networks) });

describe('ProviderService', () => {
  afterEach(() => vi.restoreAllMocks());

  describe('list', () => {
    it('forwards the whole query to listPaginated, keeps meta and presents each row with its counts', async () => {
      const listPaginated = vi
        .spyOn(ProviderRecord, 'listPaginated')
        .mockResolvedValue({ data: [ProviderRecord.fromRow(row)], meta });
      const counts = countsFor([['p-1', 3]], [['p-1', 1]]);
      const query = { page: 2, pageSize: 25, sort: 'name:desc', search: 'cog' };

      const result = await build().list(query);

      expect(listPaginated).toHaveBeenCalledWith(query);
      expect(counts).toHaveBeenCalledWith(['p-1']);
      expect(result).toEqual({ data: [{ ...row, circuitCount: 3, networkCount: 1 }], meta });
    });

    it('reads 0 for a provider the counts do not name', async () => {
      vi.spyOn(ProviderRecord, 'listPaginated').mockResolvedValue({ data: [ProviderRecord.fromRow(row)], meta });
      countsFor([], []);

      const result = await build().list({ page: 1 });

      expect(result.data[0]).toMatchObject({ circuitCount: 0, networkCount: 0 });
    });

    it('returns an empty page untouched', async () => {
      vi.spyOn(ProviderRecord, 'listPaginated').mockResolvedValue({
        data: [],
        meta: { ...meta, totalItems: 0, totalPages: 0 },
      });
      countsFor([], []);

      const result = await build().list({ page: 1 });

      expect(result).toEqual({ data: [], meta: { ...meta, totalItems: 0, totalPages: 0 } });
    });
  });

  it('findById presents the provider with its counts', async () => {
    vi.spyOn(ProviderRecord, 'findByIdOrThrow').mockResolvedValue(ProviderRecord.fromRow(row));
    countsFor([['p-1', 2]], [['p-1', 4]]);

    await expect(build().findById('p-1')).resolves.toEqual({ ...row, circuitCount: 2, networkCount: 4 });
  });

  it('create presents a new provider with no circuits or networks and never reads the counts', async () => {
    vi.spyOn(ProviderRecord, 'createOne').mockResolvedValue(ProviderRecord.fromRow(row));
    const counts = countsFor([], []);

    await expect(build().create({ name: 'Cogent', slug: 'cogent' })).resolves.toEqual({
      ...row,
      circuitCount: 0,
      networkCount: 0,
    });
    expect(counts).not.toHaveBeenCalled();
  });
});
