import { DeviceRole, RackFace, type PrismaClient } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import {
  assertRackPlacementFits,
  describeRackPlacement,
  lockRack,
  rackElevation,
  rackOccupancy,
  rackPlacementConflict,
  rackPlacementError,
  rackCandidateSelect,
  rackUtilizationPct,
  rackableDevices,
  softDeleteRack,
  unrackedDeviceCounts,
} from '../rack-occupancy.query';
import { createOrReviveRackAssignment } from '../rack-assignment.write';

type AssignmentClient = Pick<PrismaClient, 'deviceRackAssignment'>;

const rack = { id: 'rack-1', heightU: 42, startingUnit: 1 };

describe('rackUtilizationPct', () => {
  it('rounds to a whole percent of the rack height', () => {
    expect(rackUtilizationPct(10, 42)).toBe(24);
    expect(rackUtilizationPct(0, 42)).toBe(0);
  });

  it('caps at 100 and treats a zero-height rack as empty', () => {
    expect(rackUtilizationPct(50, 42)).toBe(100);
    expect(rackUtilizationPct(3, 0)).toBe(0);
  });
});

describe('rackOccupancy', () => {
  it('counts every live device but sums height only for positioned ones', async () => {
    const groupBy = vi
      .fn()
      .mockResolvedValueOnce([{ rackId: 'rack-1', _count: { _all: 3 } }])
      .mockResolvedValueOnce([{ rackId: 'rack-1', _sum: { heightU: 21 } }]);

    const occupancyFor = await rackOccupancy({ deviceRackAssignment: { groupBy } } as unknown as AssignmentClient, [
      rack,
      { id: 'rack-2', heightU: 48 },
    ]);

    expect(groupBy).toHaveBeenNthCalledWith(1, {
      by: ['rackId'],
      where: { rackId: { in: ['rack-1', 'rack-2'] }, deletedAt: null, device: { deletedAt: null } },
      _count: { _all: true },
    });
    expect(groupBy).toHaveBeenNthCalledWith(2, {
      by: ['rackId'],
      where: { rackId: { in: ['rack-1', 'rack-2'] }, position: { not: null }, deletedAt: null, device: { deletedAt: null } },
      _sum: { heightU: true },
    });
    expect(occupancyFor('rack-1')).toEqual({ deviceCount: 3, usedU: 21, utilizationPct: 50 });
    expect(occupancyFor('rack-2')).toEqual({ deviceCount: 0, usedU: 0, utilizationPct: 0 });
  });

  it('skips the queries for an empty page', async () => {
    const groupBy = vi.fn();

    const occupancyFor = await rackOccupancy({ deviceRackAssignment: { groupBy } } as unknown as AssignmentClient, []);

    expect(occupancyFor('rack-1').deviceCount).toBe(0);
    expect(groupBy).not.toHaveBeenCalled();
  });
});

describe('rackElevation', () => {
  const server = { id: 'dev-1', name: 'gpu-01', role: DeviceRole.Server };
  const pdu = { id: 'dev-2', name: 'pdu-a', role: DeviceRole.PDU };

  function clientReturning(rows: unknown[]) {
    const findMany = vi.fn().mockResolvedValue(rows);
    return { client: { deviceRackAssignment: { findMany } } as unknown as AssignmentClient, findMany };
  }

  it('marks every unit a positioned device spans and lists unpositioned devices in the 0U strip', async () => {
    const { client, findMany } = clientReturning([
      { position: 2, face: RackFace.FRONT, heightU: 2, device: server },
      { position: null, face: RackFace.REAR, heightU: 0, device: pdu },
    ]);

    const elevation = await rackElevation(client, { ...rack, heightU: 4 }, RackFace.FRONT);

    expect(findMany.mock.calls[0][0].where).toEqual({
      rackId: 'rack-1',
      deletedAt: null,
      device: { deletedAt: null },
      OR: [{ face: RackFace.FRONT }, { position: null }],
    });

    expect(elevation.units.map((u) => [u.unit, u.device?.name ?? null])).toEqual([
      [1, null],
      [2, 'gpu-01'],
      [3, 'gpu-01'],
      [4, null],
    ]);
    expect(elevation.units[1].device).toEqual({ ...server, heightU: 2, position: 2 });
    expect(elevation.zeroU).toEqual([{ ...pdu, face: RackFace.REAR }]);
  });

  it('covers both faces when no face is asked for', async () => {
    const { client, findMany } = clientReturning([]);

    const elevation = await rackElevation(client, { ...rack, heightU: 2, startingUnit: 5 });

    expect(findMany.mock.calls[0][0].where).toEqual({ rackId: 'rack-1', deletedAt: null, device: { deletedAt: null } });
    expect(elevation.units.map((u) => `${u.face}:${u.unit}`)).toEqual(['FRONT:5', 'FRONT:6', 'REAR:5', 'REAR:6']);
    expect(elevation.zeroU).toEqual([]);
  });
});

describe('rackPlacementError', () => {
  const others = [{ position: 10, heightU: 2, face: RackFace.FRONT, deviceName: 'sw-01' }];

  it('accepts a 0U placement without a position', () => {
    expect(rackPlacementError(rack, { position: null, heightU: 0, face: RackFace.FRONT }, others)).toBeNull();
  });

  it('accepts a free slot and the same units on the other face', () => {
    expect(rackPlacementError(rack, { position: 12, heightU: 1, face: RackFace.FRONT }, others)).toBeNull();
    expect(rackPlacementError(rack, { position: 10, heightU: 2, face: RackFace.REAR }, others)).toBeNull();
  });

  it('rejects an overlap on the same face', () => {
    expect(rackPlacementError(rack, { position: 11, heightU: 1, face: RackFace.FRONT }, others)).toBe(
      'U11 on the front face overlaps sw-01',
    );
  });

  it('rejects a placement outside the rack units', () => {
    expect(rackPlacementError(rack, { position: 41, heightU: 3, face: RackFace.FRONT }, [])).toBe(
      'U41 with height 3U does not fit units U1-U42',
    );
    expect(
      rackPlacementError({ heightU: 10, startingUnit: 5 }, { position: 4, heightU: 1, face: RackFace.FRONT }, []),
    ).toBe('U4 with height 1U does not fit units U5-U14');
  });

  it('rejects a positioned device with no height', () => {
    expect(rackPlacementError(rack, { position: 3, heightU: 0, face: RackFace.FRONT }, [])).toBe(
      'A device with a position must be at least 1U tall',
    );
  });
});

describe('rackPlacementConflict', () => {
  it('checks the placement only against live positioned devices of the rack', async () => {
    const findMany = vi.fn().mockResolvedValue([]);

    const conflict = await rackPlacementConflict(
      { deviceRackAssignment: { findMany } } as unknown as AssignmentClient,
      rack,
      { position: 10, face: RackFace.FRONT, heightU: 2 },
      'assignment-1',
    );

    expect(conflict).toBeNull();
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          rackId: 'rack-1',
          position: { not: null },
          deletedAt: null,
          device: { deletedAt: null },
          id: { not: 'assignment-1' },
        },
      }),
    );
  });
});

describe('unrackedDeviceCounts', () => {
  it('counts live unracked devices of the zone per role, in role order', async () => {
    const groupBy = vi.fn().mockResolvedValue([
      { role: null, _count: { _all: 1 } },
      { role: DeviceRole.PDU, _count: { _all: 4 } },
      { role: DeviceRole.Server, _count: { _all: 2 } },
    ]);

    const counts = await unrackedDeviceCounts(
      { device: { groupBy } } as unknown as Pick<PrismaClient, 'device'>,
      'zone-1',
      { supplierId: 'org-1' },
    );

    expect(groupBy).toHaveBeenCalledWith({
      by: ['role'],
      where: { supplierId: 'org-1', zoneId: 'zone-1', deletedAt: null, NOT: { rackAssignment: { is: { deletedAt: null } } } },
      _count: { _all: true },
    });
    expect(counts.map((c) => c.role)).toEqual([DeviceRole.Server, DeviceRole.PDU, null]);
  });
});

describe('rackableDevices', () => {
  it('lists live unracked devices of the zone matching the search, first 50 by name', async () => {
    const findMany = vi.fn().mockResolvedValue([]);

    await rackableDevices({ device: { findMany } } as unknown as Pick<PrismaClient, 'device'>, 'zone-1', 'pdu', {
      supplierId: 'org-1',
    });

    expect(findMany).toHaveBeenCalledWith({
      where: {
        supplierId: 'org-1',
        zoneId: 'zone-1',
        deletedAt: null,
        NOT: { rackAssignment: { is: { deletedAt: null } } },
        name: { contains: 'pdu', mode: 'insensitive' },
      },
      select: { id: true, name: true, role: true },
      orderBy: { name: 'asc' },
      take: 50,
    });
  });
});

describe('assertRackPlacementFits', () => {
  const overlapping = {
    deviceRackAssignment: {
      findMany: vi
        .fn()
        .mockResolvedValue([{ position: 10, face: RackFace.FRONT, heightU: 2, device: { name: 'gpu-01' } }]),
    },
  } as unknown as AssignmentClient;

  it('throws the caller error built from the conflict message', async () => {
    await expect(
      assertRackPlacementFits(
        overlapping,
        rack,
        { position: 11, face: RackFace.FRONT, heightU: 1 },
        (message) => new RangeError(message),
      ),
    ).rejects.toThrow(RangeError);
  });

  it('resolves when the placement fits', async () => {
    await expect(
      assertRackPlacementFits(
        overlapping,
        rack,
        { position: 20, face: RackFace.FRONT, heightU: 1 },
        (message) => new RangeError(message),
      ),
    ).resolves.toBeUndefined();
  });
});

describe('describeRackPlacement', () => {
  it('names the unit and face of a racked device', () => {
    expect(describeRackPlacement('rack-1', 12.5, RackFace.REAR)).toBe('rack rack-1 at U12.5 REAR');
  });

  it('names a device without a position as 0U', () => {
    expect(describeRackPlacement('rack-1', null, RackFace.FRONT)).toBe('rack rack-1 at 0U FRONT');
  });
});

describe('lockRack', () => {
  it('lockRack reads the rack geometry and zone with FOR UPDATE', async () => {
    const $queryRaw = vi.fn().mockResolvedValue([{ id: 'rack-1', heightU: 10, startingUnit: 1, zoneId: 'zone-1' }]);

    await expect(lockRack({ $queryRaw }, 'rack-1')).resolves.toEqual({
      id: 'rack-1',
      heightU: 10,
      startingUnit: 1,
      zoneId: 'zone-1',
    });
    const [strings, ...values] = $queryRaw.mock.calls[0];
    expect(strings.join('?')).toMatch(/FROM "Rack" WHERE id = \? AND "deletedAt" IS NULL FOR UPDATE/);
    expect(values).toEqual(['rack-1']);
  });

  it('lockRack returns null when the rack does not exist', async () => {
    const $queryRaw = vi.fn().mockResolvedValue([]);

    await expect(lockRack({ $queryRaw }, 'rack-1')).resolves.toBeNull();
  });
});

describe('softDeleteRack', () => {
  const clientWith = ({ locked = true, racked = 0, stamped = 1 } = {}) => {
    const calls: string[] = [];
    const track = <T>(name: string, value: T) =>
      vi.fn(async (_args?: { data?: { deletedAt: Date } }) => {
        calls.push(name);
        return value;
      });
    const tx = {
      $queryRaw: track('lock', locked ? [{ id: 'rack-1', heightU: 42, startingUnit: 1, zoneId: 'z' }] : []),
      rack: { updateMany: track('rack', { count: stamped }) },
      deviceRackAssignment: { count: track('count', racked), updateMany: track('assignments', {}) },
    };
    return { tx, calls };
  };

  it('locks, counts the live devices, then stamps the scoped rack and its live assignments with one stamp', async () => {
    const { tx, calls } = clientWith();

    await expect(softDeleteRack(tx as never, 'rack-1', { organizationId: 'org-1' })).resolves.toBe(0);

    expect(calls).toEqual(['lock', 'count', 'rack', 'assignments']);
    expect(tx.deviceRackAssignment.count).toHaveBeenCalledWith({
      where: { rackId: 'rack-1', deletedAt: null, device: { deletedAt: null } },
    });
    expect(tx.rack.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', id: 'rack-1', deletedAt: null },
      data: { deletedAt: expect.any(Date) },
    });
    const deletedAt = tx.rack.updateMany.mock.calls[0]?.[0]?.data?.deletedAt;
    expect(deletedAt).toBeInstanceOf(Date);
    expect(tx.deviceRackAssignment.updateMany).toHaveBeenCalledWith({
      where: { rackId: 'rack-1', deletedAt: null },
      data: { deletedAt },
    });
  });

  it('returns the live devices still racked and writes nothing', async () => {
    const { tx, calls } = clientWith({ racked: 3 });

    await expect(softDeleteRack(tx as never, 'rack-1')).resolves.toBe(3);

    expect(calls).toEqual(['lock', 'count']);
  });

  it('returns null without counting when no live rack is there to lock', async () => {
    const { tx, calls } = clientWith({ locked: false });

    await expect(softDeleteRack(tx as never, 'rack-1')).resolves.toBeNull();

    expect(calls).toEqual(['lock']);
  });

  it('returns null and leaves the assignments when the rack left the scope', async () => {
    const { tx, calls } = clientWith({ stamped: 0 });

    await expect(softDeleteRack(tx as never, 'rack-1', { organizationId: 'org-1' })).resolves.toBeNull();

    expect(calls).toEqual(['lock', 'count', 'rack']);
  });
});

describe('rackCandidateSelect', () => {
  it('reads the current rack of a device through its live assignment only', () => {
    expect(rackCandidateSelect.rackAssignment).toEqual({ where: { deletedAt: null }, select: { rackId: true } });
  });
});

describe('createOrReviveRackAssignment', () => {
  const placement = { deviceId: 'device-1', rackId: 'rack-1', position: 12, face: RackFace.FRONT, heightU: 2 };
  const clientWith = (revived: { id: string }[]) => {
    const updateManyAndReturn = vi.fn().mockResolvedValue(revived);
    const create = vi.fn().mockResolvedValue({ id: 'created-1' });
    return { updateManyAndReturn, create, tx: { deviceRackAssignment: { updateManyAndReturn, create } } as never };
  };

  it('revives the soft-deleted row of the device in place and keeps its id', async () => {
    const { tx, updateManyAndReturn, create } = clientWith([{ id: 'assignment-1' }]);

    await expect(createOrReviveRackAssignment(tx, placement)).resolves.toBe('assignment-1');

    expect(updateManyAndReturn).toHaveBeenCalledWith({
      where: { deviceId: 'device-1', deletedAt: { not: null } },
      data: { rackId: 'rack-1', position: 12, face: RackFace.FRONT, heightU: 2, deletedAt: null },
      select: { id: true },
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('creates a row when the device was never racked', async () => {
    const { tx, create } = clientWith([]);

    await expect(createOrReviveRackAssignment(tx, placement)).resolves.toBe('created-1');

    expect(create).toHaveBeenCalledWith({
      data: { deviceId: 'device-1', rackId: 'rack-1', position: 12, face: RackFace.FRONT, heightU: 2 },
      select: { id: true },
    });
  });

  it('lets the unique violation of a lost race surface from the create', async () => {
    const { tx, create } = clientWith([]);
    create.mockRejectedValue(new Error('Unique constraint failed'));

    await expect(createOrReviveRackAssignment(tx, placement)).rejects.toThrow('Unique constraint failed');
  });
});
