import { ActiveRecordRegistry } from '@repo/active-record';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { circuitCountsByCircuitType } from '../circuit-counts';

describe('circuitCountsByCircuitType', () => {
  const circuit = { groupBy: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ circuit }, null);
  });

  it('groups the circuits of every tenant by type and reads 0 for types without circuits', async () => {
    circuit.groupBy.mockResolvedValue([
      { circuitTypeId: 'transit', _count: { _all: 4 } },
      { circuitTypeId: 'cross-connect', _count: { _all: 1 } },
    ]);

    const countFor = await circuitCountsByCircuitType(['transit', 'cross-connect', 'dark-fiber']);

    expect(circuit.groupBy).toHaveBeenCalledWith({
      by: ['circuitTypeId'],
      where: { circuitTypeId: { in: ['transit', 'cross-connect', 'dark-fiber'] } },
      _count: { _all: true },
    });
    expect(countFor('transit')).toBe(4);
    expect(countFor('cross-connect')).toBe(1);
    expect(countFor('dark-fiber')).toBe(0);
  });

  it('skips the query for an empty id list', async () => {
    const countFor = await circuitCountsByCircuitType([]);

    expect(countFor('transit')).toBe(0);
    expect(circuit.groupBy).not.toHaveBeenCalled();
  });
});
