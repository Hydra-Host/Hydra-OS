import { ZoneAddressType, type Prisma } from '@repo/database';

import { parseBoundaryOrEmpty, resolveRegionForPoint, type RegionShape } from './geo';

/** Both the pooled client and a transaction client fit: callers choose the atomicity. */
export type RegionAssignmentClient = Pick<Prisma.TransactionClient, 'region' | 'zone'>;

export interface LoadedRegion extends RegionShape {
  slug: string;
  priority: number;
}

export interface RecomputeSummary {
  total: number;
  assigned: number;
  unassigned: number;
}

const PRIMARY_COORDINATES = {
  addresses: {
    where: { type: ZoneAddressType.PRIMARY, deletedAt: null },
    select: { latitude: true, longitude: true },
    take: 1,
  },
} satisfies Prisma.ZoneSelect;

function resolveFromAddress(
  address: { latitude: number | null; longitude: number | null } | undefined,
  regions: LoadedRegion[],
): string | null {
  return address?.latitude != null && address.longitude != null
    ? resolveRegionForPoint(address.longitude, address.latitude, regions)
    : null;
}

/** Priority-ascending, so the first containing boundary wins. A corrupt boundary stays in the centroid fallback. */
export async function loadRegions(
  client: Pick<Prisma.TransactionClient, 'region'>,
  onInvalidBoundary: (regionSlug: string) => void,
): Promise<LoadedRegion[]> {
  const rows = await client.region.findMany({ orderBy: { priority: 'asc' } });
  return rows.map((row) => ({
    id: row.id,
    slug: row.slug,
    priority: row.priority,
    centroid: [row.centroidLng, row.centroidLat],
    boundary: parseBoundaryOrEmpty(row.boundary, () => onInvalidBoundary(row.slug)),
  }));
}

/** Assigns from the primary address coordinates, or clears the region when they are absent. */
export async function assignZone(
  client: RegionAssignmentClient,
  zoneId: string,
  onInvalidBoundary: (regionSlug: string) => void,
  regions?: LoadedRegion[],
): Promise<string | null> {
  const loaded = regions ?? (await loadRegions(client, onInvalidBoundary));
  const zone = await client.zone.findUnique({
    where: { id: zoneId },
    select: { regionId: true, ...PRIMARY_COORDINATES },
  });
  if (!zone) return null;

  const regionId = resolveFromAddress(zone.addresses[0], loaded);
  if (regionId !== zone.regionId) {
    await client.zone.update({ where: { id: zoneId }, data: { regionId } });
  }
  return regionId;
}

/** Zones of every tenant: a region is global, so its boundary decides every zone. Run it inside the writer's transaction. */
export async function recomputeAllZones(
  tx: RegionAssignmentClient,
  onInvalidBoundary: (regionSlug: string) => void,
): Promise<RecomputeSummary> {
  const regions = await loadRegions(tx, onInvalidBoundary);
  const zones = await tx.zone.findMany({
    where: { deletedAt: null },
    select: { id: true, regionId: true, ...PRIMARY_COORDINATES },
  });

  let assigned = 0;
  const moves = new Map<string | null, string[]>();
  for (const zone of zones) {
    const regionId = resolveFromAddress(zone.addresses[0], regions);
    if (regionId) assigned++;
    if (regionId !== zone.regionId) moves.set(regionId, [...(moves.get(regionId) ?? []), zone.id]);
  }
  for (const [regionId, ids] of moves) {
    await tx.zone.updateMany({ where: { id: { in: ids } }, data: { regionId } });
  }
  return { total: zones.length, assigned, unassigned: zones.length - assigned };
}
