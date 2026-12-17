import { describe, expect, it, vi } from 'vitest';

import { parseBoundaryOrEmpty, resolveRegionForPoint, type RegionShape } from '../geo';

const square = (west: number, south: number, east: number, north: number) => ({
  type: 'MultiPolygon' as const,
  coordinates: [
    [
      [
        [west, south],
        [east, south],
        [east, north],
        [west, north],
        [west, south],
      ],
    ],
  ],
});

const NORTH_AMERICA: RegionShape = { id: 'na', centroid: [-100, 45], boundary: square(-170, 13, -50, 75) };
const WIDE: RegionShape = { id: 'wide', centroid: [0, 0], boundary: square(-180, -90, 180, 90) };
const EUROPE: RegionShape = { id: 'eu', centroid: [10, 50], boundary: { type: 'MultiPolygon', coordinates: [] } };

describe('resolveRegionForPoint', () => {
  it('returns the region whose boundary contains the point', () => {
    expect(resolveRegionForPoint(-96.8, 32.78, [NORTH_AMERICA, EUROPE])).toBe('na');
  });

  it('prefers the first region in priority order when boundaries overlap', () => {
    expect(resolveRegionForPoint(-96.8, 32.78, [NORTH_AMERICA, WIDE])).toBe('na');
    expect(resolveRegionForPoint(-96.8, 32.78, [WIDE, NORTH_AMERICA])).toBe('wide');
  });

  it('falls back to the nearest centroid when no boundary contains the point', () => {
    expect(resolveRegionForPoint(8.68, 50.11, [NORTH_AMERICA, EUROPE])).toBe('eu');
  });

  it('returns null without regions', () => {
    expect(resolveRegionForPoint(0, 0, [])).toBeNull();
  });
});

describe('parseBoundaryOrEmpty', () => {
  it('returns an empty boundary and reports a boundary that fails validation', () => {
    const onInvalid = vi.fn();

    expect(parseBoundaryOrEmpty({ type: 'Polygon' }, onInvalid)).toEqual({ type: 'MultiPolygon', coordinates: [] });
    expect(onInvalid).toHaveBeenCalledOnce();
  });

  it('returns a valid boundary untouched', () => {
    expect(parseBoundaryOrEmpty(square(0, 0, 1, 1), () => undefined)).toEqual(square(0, 0, 1, 1));
  });
});
