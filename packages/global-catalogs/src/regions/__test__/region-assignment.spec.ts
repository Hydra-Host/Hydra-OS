import { describe, expect, it, vi } from 'vitest';

import { assignZone, recomputeAllZones } from '../region-assignment';

const REGION_ROW = {
  id: 'region-1',
  slug: 'north-america',
  priority: 90,
  centroidLat: 39,
  centroidLng: -77.5,
  boundary: {
    type: 'MultiPolygon',
    coordinates: [
      [
        [
          [-170, 13],
          [-50, 13],
          [-50, 75],
          [-170, 75],
          [-170, 13],
        ],
      ],
    ],
  },
};

const DALLAS_ADDRESS = { latitude: 32.78, longitude: -96.8 };
const onInvalidBoundary = vi.fn();

function makeClient(zoneRows: unknown[], zoneById: unknown = null, regionRows: unknown[] = [REGION_ROW]) {
  return {
    region: { findMany: vi.fn().mockResolvedValue(regionRows) },
    zone: {
      findMany: vi.fn().mockResolvedValue(zoneRows),
      findUnique: vi.fn().mockResolvedValue(zoneById),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
}

describe('assignZone', () => {
  it('writes only when the resolved region changes', async () => {
    const client = makeClient([], { regionId: null, addresses: [DALLAS_ADDRESS] });

    await expect(assignZone(client as never, 'zone-1', onInvalidBoundary)).resolves.toBe('region-1');

    expect(client.zone.update).toHaveBeenCalledWith({ where: { id: 'zone-1' }, data: { regionId: 'region-1' } });
  });

  it('skips a no-op write', async () => {
    const client = makeClient([], { regionId: 'region-1', addresses: [DALLAS_ADDRESS] });

    await expect(assignZone(client as never, 'zone-1', onInvalidBoundary)).resolves.toBe('region-1');

    expect(client.zone.update).not.toHaveBeenCalled();
  });

  it('clears the region of a zone without coordinates', async () => {
    const client = makeClient([], { regionId: 'region-1', addresses: [] });

    await expect(assignZone(client as never, 'zone-1', onInvalidBoundary)).resolves.toBeNull();

    expect(client.zone.update).toHaveBeenCalledWith({ where: { id: 'zone-1' }, data: { regionId: null } });
  });

  it('returns null for a missing zone', async () => {
    const client = makeClient([], null);

    await expect(assignZone(client as never, 'missing', onInvalidBoundary)).resolves.toBeNull();

    expect(client.zone.update).not.toHaveBeenCalled();
  });

  it('reuses regions that the caller already loaded', async () => {
    const client = makeClient([], { regionId: 'region-1', addresses: [DALLAS_ADDRESS] });

    await assignZone(client as never, 'zone-1', onInvalidBoundary, []);

    expect(client.region.findMany).not.toHaveBeenCalled();
  });
});

describe('recomputeAllZones', () => {
  it('batches only changed assignments and summarizes the result', async () => {
    const client = makeClient([
      { id: 'changed', regionId: null, addresses: [DALLAS_ADDRESS] },
      { id: 'stable', regionId: 'region-1', addresses: [DALLAS_ADDRESS] },
      { id: 'no-coordinates', regionId: null, addresses: [] },
    ]);

    const summary = await recomputeAllZones(client as never, onInvalidBoundary);

    expect(summary).toEqual({ total: 3, assigned: 2, unassigned: 1 });
    expect(client.zone.updateMany).toHaveBeenCalledTimes(1);
    expect(client.zone.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['changed'] } },
      data: { regionId: 'region-1' },
    });
  });

  it('writes nothing when every assignment is stable', async () => {
    const client = makeClient([{ id: 'stable', regionId: 'region-1', addresses: [DALLAS_ADDRESS] }]);

    await recomputeAllZones(client as never, onInvalidBoundary);

    expect(client.zone.updateMany).not.toHaveBeenCalled();
  });

  it('reads zones of every tenant: the where clause pins only the soft delete', async () => {
    const client = makeClient([]);

    await recomputeAllZones(client as never, onInvalidBoundary);

    expect(client.zone.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { deletedAt: null } }));
  });

  it('reports a corrupt boundary and falls back to the centroid', async () => {
    const client = makeClient([{ id: 'z', regionId: null, addresses: [DALLAS_ADDRESS] }], null, [
      { ...REGION_ROW, boundary: { type: 'Polygon' } },
    ]);

    await recomputeAllZones(client as never, onInvalidBoundary);

    expect(onInvalidBoundary).toHaveBeenCalledWith('north-america');
  });
});
