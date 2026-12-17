import { ActiveRecordRegistry } from '@repo/active-record';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { facilityChildCounts } from '../facility-child-counts';

describe('facilityChildCounts', () => {
  const colocation = { groupBy: vi.fn() };
  const contact = { groupBy: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ colocation, contact }, null);
  });

  it('reads live colocations and contacts per facility, zero for a facility with neither', async () => {
    colocation.groupBy.mockResolvedValue([{ facilityId: 'f-1', _count: { _all: 2 } }]);
    contact.groupBy.mockResolvedValue([{ facilityId: 'f-2', _count: { _all: 5 } }]);

    const countsFor = await facilityChildCounts(['f-1', 'f-2', 'f-3']);

    expect(countsFor('f-1')).toEqual({ colocations: 2, contacts: 0 });
    expect(countsFor('f-2')).toEqual({ colocations: 0, contacts: 5 });
    expect(countsFor('f-3')).toEqual({ colocations: 0, contacts: 0 });
    expect(colocation.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ where: { facilityId: { in: ['f-1', 'f-2', 'f-3'] }, deletedAt: null } }),
    );
  });

  it('skips both queries for an empty id list', async () => {
    const countsFor = await facilityChildCounts([]);

    expect(countsFor('f-1')).toEqual({ colocations: 0, contacts: 0 });
    expect(colocation.groupBy).not.toHaveBeenCalled();
    expect(contact.groupBy).not.toHaveBeenCalled();
  });
});
