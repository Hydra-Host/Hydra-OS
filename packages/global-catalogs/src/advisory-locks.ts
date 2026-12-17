import type { Prisma } from '@repo/database';

// Lock order: colocation before zone. Nothing takes a zone lock first, so the pair cannot deadlock.
// The keys are shared with every other writer of these rows; changing one splits the lock set.

async function advisoryXactLock(tx: Prisma.TransactionClient, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}

/** Serializes facility deletion against colocation creation under it. */
export function lockFacilityChildWrites(tx: Prisma.TransactionClient, facilityId: string): Promise<void> {
  return advisoryXactLock(tx, `facility-colocations:${facilityId}`);
}

/** Serializes colocation deletion, zone attach/detach and contact writes of one colocation. Take it before the zone lock. */
export function lockColocationZoneWrites(tx: Prisma.TransactionClient, colocationId: string): Promise<void> {
  return advisoryXactLock(tx, `colocation-zones:${colocationId}`);
}

/** Serializes writes to one zone's colocation link; the invariant is per zone, so two colocations cannot both claim it. */
export function lockZoneAttachment(tx: Prisma.TransactionClient, zoneId: string): Promise<void> {
  return advisoryXactLock(tx, `zone-colocation:${zoneId}`);
}
