import { ActiveRecordRegistry } from '@repo/active-record';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { providerCountsForCaller, providerNetworkCircuitCountsForCaller } from '../provider-counts';

describe('provider counts for the caller', () => {
  const client = {
    circuit: { groupBy: vi.fn() },
    providerNetwork: { groupBy: vi.fn() },
    circuitTermination: { groupBy: vi.fn() },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest(client, () => ({ organizationId: 'org-1', permissions: new Set<string>() }));
  });

  afterEach(() => {
    ActiveRecordRegistry.configureForTest({}, null);
  });

  it('scopes the circuit counts to the caller organization and leaves the network counts unscoped', async () => {
    client.circuit.groupBy.mockResolvedValue([{ providerId: 'p-1', _count: { _all: 3 } }]);
    client.providerNetwork.groupBy.mockResolvedValue([{ providerId: 'p-2', _count: { _all: 5 } }]);

    const counts = await providerCountsForCaller(['p-1', 'p-2']);

    expect(client.circuit.groupBy).toHaveBeenCalledWith({
      by: ['providerId'],
      where: { providerId: { in: ['p-1', 'p-2'] }, organizationId: 'org-1' },
      _count: { _all: true },
    });
    expect(client.providerNetwork.groupBy).toHaveBeenCalledWith({
      by: ['providerId'],
      where: { providerId: { in: ['p-1', 'p-2'] } },
      _count: { _all: true },
    });
    expect(counts.circuits).toEqual(new Map([['p-1', 3]]));
    expect(counts.networks).toEqual(new Map([['p-2', 5]]));
  });

  it('counts distinct circuits per network within the caller organization', async () => {
    client.circuitTermination.groupBy.mockResolvedValue([
      { providerNetworkId: 'n-1', circuitId: 'c-1' },
      { providerNetworkId: 'n-1', circuitId: 'c-2' },
      { providerNetworkId: 'n-2', circuitId: 'c-1' },
    ]);

    const counts = await providerNetworkCircuitCountsForCaller(['n-1', 'n-2']);

    expect(client.circuitTermination.groupBy).toHaveBeenCalledWith({
      by: ['providerNetworkId', 'circuitId'],
      where: {
        providerNetworkId: { in: ['n-1', 'n-2'] },
        deletedAt: null,
        circuit: { organizationId: 'org-1' },
      },
    });
    expect(counts).toEqual(
      new Map([
        ['n-1', 2],
        ['n-2', 1],
      ]),
    );
  });

  it('fails closed without a request context', async () => {
    ActiveRecordRegistry.configureForTest(client, null);

    await expect(providerCountsForCaller(['p-1'])).rejects.toThrow();
    expect(client.circuit.groupBy).not.toHaveBeenCalled();
  });
});
