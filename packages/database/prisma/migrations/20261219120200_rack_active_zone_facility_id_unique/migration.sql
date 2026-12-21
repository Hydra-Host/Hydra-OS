-- The only statement in its file, so Prisma runs it outside a transaction block and it never blocks rack writes.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Rack_active_zoneId_facilityId_unique" ON "Rack"("zoneId", "facilityId") WHERE "deletedAt" IS NULL;
