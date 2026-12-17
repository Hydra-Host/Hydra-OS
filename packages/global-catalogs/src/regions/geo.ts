import { GeoJsonMultiPolygonSchema, type GeoJsonMultiPolygon } from '@repo/api-client';

// GeoJSON order: [lng, lat].

/** A region boundary is always stored as a MultiPolygon for a uniform shape. */
export const MultiPolygonGeometrySchema = GeoJsonMultiPolygonSchema;

export type MultiPolygonGeometry = GeoJsonMultiPolygon;

export type Position = [number, number];

/** An empty MultiPolygon: never matches point-in-polygon. */
const EMPTY_MULTIPOLYGON: MultiPolygonGeometry = { type: 'MultiPolygon', coordinates: [] };

/** Degrade a malformed boundary to an empty MultiPolygon (excluded from point-in-polygon, still in
 *  the nearest-centroid fallback) so corruption can't strip a region; `onInvalid` fires once per bad boundary. */
export function parseBoundaryOrEmpty(raw: unknown, onInvalid?: () => void): MultiPolygonGeometry {
  const parsed = MultiPolygonGeometrySchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  onInvalid?.();
  return EMPTY_MULTIPOLYGON;
}

function toPosition(raw: number[] | undefined): Position | null {
  const [x, y] = raw ?? [];
  return x === undefined || y === undefined ? null : [x, y];
}

/** Ray-casting (even-odd) test: is the point inside this single linear ring?
 *  `x` = longitude, `y` = latitude. Winding order is irrelevant. */
function pointInRing([x, y]: Position, ring: number[][]): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const current = toPosition(ring[i]);
    const previous = toPosition(ring[j]);
    if (!current || !previous) continue;
    const [xi, yi] = current;
    const [xj, yj] = previous;
    const intersects = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/** Inside the polygon's outer ring AND not inside any hole ring. */
function pointInPolygon(point: Position, rings: number[][][]): boolean {
  const [outer, ...holes] = rings;
  if (!outer || !pointInRing(point, outer)) return false;
  return !holes.some((hole) => pointInRing(point, hole));
}

/** Inside any of the MultiPolygon's polygons. */
export function pointInMultiPolygon(point: Position, geometry: MultiPolygonGeometry): boolean {
  return geometry.coordinates.some((polygon) => pointInPolygon(point, polygon));
}

/** Great-circle distance in kilometres between two `[lng, lat]` points. */
export function haversineKm([lng1, lat1]: Position, [lng2, lat2]: Position): number {
  const R = 6371;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/** A region reduced to what region resolution needs. */
export interface RegionShape {
  id: string;
  centroid: Position;
  boundary: MultiPolygonGeometry;
}

/** Resolve `[lng, lat]` to a region id; `regions` MUST be priority-ascending (first containing boundary
 *  wins), falling back to nearest centroid. Null only when `regions` is empty. Pure — no IO. */
export function resolveRegionForPoint(lng: number, lat: number, regions: RegionShape[]): string | null {
  const [first, ...rest] = regions;
  if (!first) return null;
  const point: Position = [lng, lat];

  const contained = regions.find((region) => pointInMultiPolygon(point, region.boundary));
  if (contained) return contained.id;

  let nearest = first;
  let nearestDist = haversineKm(point, first.centroid);
  for (const region of rest) {
    const dist = haversineKm(point, region.centroid);
    if (dist < nearestDist) {
      nearest = region;
      nearestDist = dist;
    }
  }
  return nearest.id;
}
