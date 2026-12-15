import type { Prisma } from '@repo/database';

// Same keys as the other writer, so both serialize on one lock set.
// Lock order: colocation before zone. Nothing takes a zone lock first, so the pair cannot deadlock.

export function lockFacilityChildWrites(tx: Prisma.TransactionClient, facilityId: string): Promise<void> {
  return advisoryLock(tx, `facility-colocations:${facilityId}`);
}

export function lockColocationZoneWrites(tx: Prisma.TransactionClient, colocationId: string): Promise<void> {
  return advisoryLock(tx, `colocation-zones:${colocationId}`);
}

export function lockZoneAttachment(tx: Prisma.TransactionClient, zoneId: string): Promise<void> {
  return advisoryLock(tx, `zone-colocation:${zoneId}`);
}

async function advisoryLock(tx: Prisma.TransactionClient, key: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
}
