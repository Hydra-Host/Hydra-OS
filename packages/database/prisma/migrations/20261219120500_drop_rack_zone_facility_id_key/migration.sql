-- The only statement in its file, so Prisma runs it outside a transaction block; the partial index built before replaces it.
DROP INDEX CONCURRENTLY IF EXISTS "Rack_zoneId_facilityId_key";
