import type { PrismaClient } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { deviceModelCountsByManufacturer } from '../device-model-counts';

describe('deviceModelCountsByManufacturer', () => {
  it('groups by manufacturer id and reads 0 for manufacturers without models', async () => {
    const groupBy = vi.fn().mockResolvedValue([
      { manufacturerId: 'dell', _count: { _all: 3 } },
      { manufacturerId: 'supermicro', _count: { _all: 2 } },
    ]);

    const countFor = await deviceModelCountsByManufacturer(
      { deviceModel: { groupBy } } as unknown as Pick<PrismaClient, 'deviceModel'>,
      ['dell', 'supermicro', 'nvidia'],
    );

    expect(groupBy).toHaveBeenCalledWith({
      by: ['manufacturerId'],
      where: { manufacturerId: { in: ['dell', 'supermicro', 'nvidia'] } },
      _count: { _all: true },
    });
    expect(countFor('dell')).toBe(3);
    expect(countFor('supermicro')).toBe(2);
    expect(countFor('nvidia')).toBe(0);
  });

  it('skips the query for an empty id list', async () => {
    const groupBy = vi.fn();

    const countFor = await deviceModelCountsByManufacturer(
      { deviceModel: { groupBy } } as unknown as Pick<PrismaClient, 'deviceModel'>,
      [],
    );

    expect(countFor('dell')).toBe(0);
    expect(groupBy).not.toHaveBeenCalled();
  });
});
