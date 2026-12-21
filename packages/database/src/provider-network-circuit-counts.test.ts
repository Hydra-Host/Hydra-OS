import { describe, expect, it, vi } from 'vitest';
import { providerNetworkCircuitCounts } from './index';

describe('providerNetworkCircuitCounts', () => {
  it('counts each circuit once per network and passes the circuit scope through', async () => {
    const groupBy = vi.fn().mockResolvedValue([
      { providerNetworkId: 'pn-1', circuitId: 'c-1' },
      { providerNetworkId: 'pn-1', circuitId: 'c-2' },
      { providerNetworkId: 'pn-2', circuitId: 'c-1' },
    ]);

    const counts = await providerNetworkCircuitCounts({ circuitTermination: { groupBy } } as never, ['pn-1', 'pn-2'], {
      organizationId: 'org-1',
    });

    expect(counts).toEqual(
      new Map([
        ['pn-1', 2],
        ['pn-2', 1],
      ]),
    );
    expect(groupBy).toHaveBeenCalledWith({
      by: ['providerNetworkId', 'circuitId'],
      where: {
        providerNetworkId: { in: ['pn-1', 'pn-2'] },
        deletedAt: null,
        circuit: { organizationId: 'org-1' },
      },
    });
  });

  it('skips the query when there are no networks', async () => {
    const groupBy = vi.fn();

    await expect(providerNetworkCircuitCounts({ circuitTermination: { groupBy } } as never, [])).resolves.toEqual(
      new Map(),
    );
    expect(groupBy).not.toHaveBeenCalled();
  });
});
