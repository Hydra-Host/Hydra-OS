import { ActiveRecordRegistry } from '@repo/active-record';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  operatorProviderCounts,
  operatorProviderNetworkCircuitCounts,
  providerCircuitCounts,
  providerNetworkCounts,
} from '../provider-counts';

describe('provider counts', () => {
  const client = {
    circuit: { groupBy: vi.fn() },
    providerNetwork: { groupBy: vi.fn() },
    circuitTermination: { groupBy: vi.fn() },
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest(client, null);
  });

  it('counts the circuits of every tenant per provider by default', async () => {
    client.circuit.groupBy.mockResolvedValue([{ providerId: 'p-1', _count: { _all: 4 } }]);

    const counts = await providerCircuitCounts(ActiveRecordRegistry.client, ['p-1', 'p-2']);

    expect(client.circuit.groupBy).toHaveBeenCalledWith({
      by: ['providerId'],
      where: { providerId: { in: ['p-1', 'p-2'] } },
      _count: { _all: true },
    });
    expect(counts).toEqual(new Map([['p-1', 4]]));
  });

  it('narrows the circuits to the where it is given', async () => {
    client.circuit.groupBy.mockResolvedValue([]);

    await providerCircuitCounts(ActiveRecordRegistry.client, ['p-1'], {
      organizationId: 'org-1',
    });

    expect(client.circuit.groupBy).toHaveBeenCalledWith({
      by: ['providerId'],
      where: { providerId: { in: ['p-1'] }, organizationId: 'org-1' },
      _count: { _all: true },
    });
  });

  it('counts the networks per provider', async () => {
    client.providerNetwork.groupBy.mockResolvedValue([{ providerId: 'p-1', _count: { _all: 2 } }]);

    await expect(providerNetworkCounts(ActiveRecordRegistry.client, ['p-1'])).resolves.toEqual(new Map([['p-1', 2]]));
    expect(client.providerNetwork.groupBy).toHaveBeenCalledWith({
      by: ['providerId'],
      where: { providerId: { in: ['p-1'] } },
      _count: { _all: true },
    });
  });

  it('skips both queries for an empty id list', async () => {
    await expect(providerCircuitCounts(ActiveRecordRegistry.client, [])).resolves.toEqual(new Map());
    await expect(providerNetworkCounts(ActiveRecordRegistry.client, [])).resolves.toEqual(new Map());
    expect(client.circuit.groupBy).not.toHaveBeenCalled();
    expect(client.providerNetwork.groupBy).not.toHaveBeenCalled();
  });

  it('counts every tenant for the operator provider counts', async () => {
    client.circuit.groupBy.mockResolvedValue([{ providerId: 'p-1', _count: { _all: 4 } }]);
    client.providerNetwork.groupBy.mockResolvedValue([{ providerId: 'p-2', _count: { _all: 2 } }]);

    const counts = await operatorProviderCounts(['p-1', 'p-2']);

    expect(counts.circuits).toEqual(new Map([['p-1', 4]]));
    expect(counts.networks).toEqual(new Map([['p-2', 2]]));
    expect(client.circuit.groupBy).toHaveBeenCalledWith({
      by: ['providerId'],
      where: { providerId: { in: ['p-1', 'p-2'] } },
      _count: { _all: true },
    });
  });

  it('counts distinct circuits of every tenant per network for the operator', async () => {
    client.circuitTermination.groupBy.mockResolvedValue([
      { providerNetworkId: 'n-1', circuitId: 'c-1' },
      { providerNetworkId: 'n-1', circuitId: 'c-2' },
    ]);

    await expect(operatorProviderNetworkCircuitCounts(['n-1'])).resolves.toEqual(new Map([['n-1', 2]]));
    expect(client.circuitTermination.groupBy).toHaveBeenCalledWith({
      by: ['providerNetworkId', 'circuitId'],
      where: { providerNetworkId: { in: ['n-1'] }, deletedAt: null, circuit: {} },
    });
  });
});
