import { ActiveRecordRegistry } from '@repo/active-record';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LiveContactRecord } from '../live-contact.record';

describe('LiveContactRecord', () => {
  const contact = { count: vi.fn(), groupBy: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    ActiveRecordRegistry.configureForTest({ contact }, null);
  });

  it('counts the live contacts of one parent, on the given transaction client', async () => {
    const txContact = { count: vi.fn().mockResolvedValue(3) };

    await expect(LiveContactRecord.countFor('facilityId', 'f-1', { contact: txContact } as never)).resolves.toBe(3);

    expect(txContact.count).toHaveBeenCalledWith({ where: { facilityId: 'f-1', deletedAt: null } });
  });

  it('groups the contact counts per parent id and drops rows with no parent', async () => {
    contact.groupBy.mockResolvedValue([
      { colocationId: 'c-1', _count: { _all: 2 } },
      { colocationId: null, _count: { _all: 9 } },
    ]);

    const counts = await LiveContactRecord.countsFor('colocationId', ['c-1', 'c-2']);

    expect(counts).toEqual(new Map([['c-1', 2]]));
  });

  it('counts only live contacts of the given parents', async () => {
    contact.groupBy.mockResolvedValue([]);

    await LiveContactRecord.countsFor('manufacturerId', ['m-1', 'm-2']);

    expect(contact.groupBy).toHaveBeenCalledWith({
      by: ['manufacturerId'],
      where: { manufacturerId: { in: ['m-1', 'm-2'] }, deletedAt: null },
      _count: { _all: true },
    });
  });

  it('skips the query for an empty id list', async () => {
    await expect(LiveContactRecord.countsFor('manufacturerId', [])).resolves.toEqual(new Map());
    expect(contact.groupBy).not.toHaveBeenCalled();
  });
});
