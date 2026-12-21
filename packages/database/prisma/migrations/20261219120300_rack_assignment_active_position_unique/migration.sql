-- The only statement in its file, so Prisma runs it outside a transaction block and it never blocks rack writes.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "DeviceRackAssignment_active_rackId_position_face_unique" ON "DeviceRackAssignment"("rackId", "position", "face") WHERE "deletedAt" IS NULL;
