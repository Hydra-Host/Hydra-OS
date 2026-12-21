import { describe, expect, it } from 'vitest';
import { circuitTerminationFilters } from './index';

describe('circuitTerminationFilters', () => {
  it('matches the zone and the provider network on separate terminations', () => {
    expect(circuitTerminationFilters({ zoneId: 'zone-1', providerNetworkId: 'pn-1' })).toEqual([
      { terminations: { some: { zoneId: 'zone-1', deletedAt: null } } },
      { terminations: { some: { providerNetworkId: 'pn-1', deletedAt: null } } },
    ]);
  });

  it('adds no filter when neither is set', () => {
    expect(circuitTerminationFilters({})).toEqual([]);
  });
});
