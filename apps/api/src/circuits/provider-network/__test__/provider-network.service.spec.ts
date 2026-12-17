import { ProviderNetworkRecord } from '@repo/global-catalogs';
import type { ContextService } from 'src/common/context/context.service';
import { afterEach, describe, expect, it, vi } from 'vitest';

import * as providerCounts from '../../provider-counts';
import { ProviderNetworkPresenter } from '../provider-network.presenter';
import { ProviderNetworkService } from '../provider-network.service';

const row = {
  id: 'pn-1',
  name: 'Cogent MPLS Backbone',
  description: null,
  comments: null,
  providerId: 'p-1',
  provider: { id: 'p-1', name: 'Cogent' },
  createdAt: new Date('2026-09-01T00:00:00Z'),
  updatedAt: new Date('2026-09-02T00:00:00Z'),
};

const meta = { page: 2, pageSize: 25, totalItems: 51, totalPages: 3 };

const build = () => new ProviderNetworkService({ requireInstanceOperator: vi.fn() } as unknown as ContextService);

describe('ProviderNetworkService', () => {
  afterEach(() => vi.restoreAllMocks());

  describe('list', () => {
    it('forwards the whole query to listPaginated, keeps meta and presents every row', async () => {
      const record: ProviderNetworkRecord = ProviderNetworkRecord.fromRow(row);
      vi.spyOn(providerCounts, 'providerNetworkCircuitCountsForCaller').mockResolvedValue(new Map([['pn-1', 3]]));
      const listPaginated = vi
        .spyOn(ProviderNetworkRecord, 'listPaginated')
        .mockResolvedValue({ data: [record], meta });
      const query = { page: 2, pageSize: 25, sort: 'name:desc', search: 'mpls', providerId: 'p-1' };

      const result = await build().list(query);

      expect(listPaginated).toHaveBeenCalledWith(query);
      expect(result.meta).toEqual(meta);
      expect(result.data).toEqual([ProviderNetworkPresenter.toResponse(record, 3)]);
      expect(result.data[0]).toMatchObject({ provider: { id: 'p-1', name: 'Cogent' }, circuitCount: 3 });
    });

    it('defaults the circuit count to zero for a network no circuit ends on', async () => {
      vi.spyOn(ProviderNetworkRecord, 'listPaginated').mockResolvedValue({
        data: [ProviderNetworkRecord.fromRow(row)],
        meta,
      });
      vi.spyOn(providerCounts, 'providerNetworkCircuitCountsForCaller').mockResolvedValue(new Map());

      const result = await build().list({ page: 1 });

      expect(result.data[0]?.circuitCount).toBe(0);
    });

    it('returns an empty page untouched', async () => {
      vi.spyOn(providerCounts, 'providerNetworkCircuitCountsForCaller').mockResolvedValue(new Map());
      vi.spyOn(ProviderNetworkRecord, 'listPaginated').mockResolvedValue({
        data: [],
        meta: { ...meta, totalItems: 0, totalPages: 0 },
      });

      const result = await build().list({ page: 1 });

      expect(result).toEqual({ data: [], meta: { ...meta, totalItems: 0, totalPages: 0 } });
    });
  });

  describe('findById', () => {
    it('presents the network with its provider and circuit count', async () => {
      vi.spyOn(ProviderNetworkRecord, 'findByIdOrThrow').mockResolvedValue(ProviderNetworkRecord.fromRow(row));
      const circuitCounts = vi.spyOn(providerCounts, 'providerNetworkCircuitCountsForCaller').mockResolvedValue(new Map([['pn-1', 2]]));

      const result = await build().findById('pn-1');

      expect(circuitCounts).toHaveBeenCalledWith(['pn-1']);
      expect(result).toMatchObject({ id: 'pn-1', provider: { id: 'p-1', name: 'Cogent' }, circuitCount: 2 });
    });
  });

  describe('update', () => {
    it('presents the updated network with its provider and circuit count', async () => {
      const updateById = vi
        .spyOn(ProviderNetworkRecord, 'updateById')
        .mockResolvedValue(ProviderNetworkRecord.fromRow({ ...row, name: 'Cogent Metro' }));
      vi.spyOn(providerCounts, 'providerNetworkCircuitCountsForCaller').mockResolvedValue(new Map([['pn-1', 4]]));

      const result = await build().update('pn-1', { name: 'Cogent Metro' });

      expect(updateById).toHaveBeenCalledWith('pn-1', { name: 'Cogent Metro' });
      expect(result).toMatchObject({
        name: 'Cogent Metro',
        provider: { id: 'p-1', name: 'Cogent' },
        circuitCount: 4,
      });
    });
  });
});
