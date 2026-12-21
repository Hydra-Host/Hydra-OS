// The zone pill of the hub gateways list matches a gateway through the zone of its prefix, by name.
import { paginateQuery } from '@repo/database/pagination';
import { describe, expect, it, vi } from 'vitest';

import { gatewayPaginationConfig } from '../gateway.pagination';

describe('gatewayPaginationConfig', () => {
  it('filters gateways by the zone of their prefix', async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    await paginateQuery({ findMany, count: () => Promise.resolve(0) }, { filters: 'zone:eq:ZONE-A' }, gatewayPaginationConfig);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { AND: [{ prefix: { zone: { name: { equals: 'ZONE-A', mode: 'insensitive' } } } }] },
      }),
    );
  });
});
