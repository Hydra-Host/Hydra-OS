import { describe, expect, it, vi } from 'vitest';
import type { CliApiClient } from '../../client.js';
import { getServer, listServers } from '../servers.js';

// `hydraos servers` and `hydraos inventory` map the same API price totals, which arrive as
// unrounded Decimals. Both surfaces must honour the same whole-cent contract for *Cents fields,
// otherwise the same listing reports a billable value on one command and a fractional one on the other.
describe('dcim server prices', () => {
  it('reports the list price in whole cents and keeps a missing price null', async () => {
    const getServers = vi.fn().mockResolvedValue({
      status: 200,
      body: {
        data: [
          { id: 'device-1', name: 'a', listing: { onDemandPrice: { perHour: { total: 1.25 } } } },
          { id: 'device-2', name: 'b', listing: null },
        ],
        meta: { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 },
      },
    });

    const result = await listServers({ getServers } as unknown as CliApiClient, { page: 1, pageSize: 20 });

    expect(result.data.map((s) => s.pricePerHourCents)).toEqual([1, null]);
  });

  it('reports every detail price in whole cents', async () => {
    const getServerById = vi.fn().mockResolvedValue({
      status: 200,
      body: {
        id: 'device-1',
        name: 'a',
        listing: {
          onDemandPrice: { perHour: { total: 929.5 } },
          interruptiblePrice: { perHour: { total: 0.75 } },
        },
        deployment: { reservation: { billingFrequency: 'HOURLY', pricePerDeviceHour: 104.4 } },
      },
    });

    const result = await getServer({ getServerById } as unknown as CliApiClient, 'device-1');

    expect(result.listing.onDemandPricePerHourCents).toBe(930);
    expect(result.listing.interruptiblePricePerHourCents).toBe(1);
    expect(result.deployment?.pricePerHourCents).toBe(104);
  });
});
