-- The only statement in its file, so Prisma runs it outside a transaction block; the partial index built before replaces it.
DROP INDEX CONCURRENTLY IF EXISTS "DeviceRackAssignment_rackId_position_face_key";
