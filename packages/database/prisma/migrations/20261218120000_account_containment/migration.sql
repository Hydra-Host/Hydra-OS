-- classification: internal (adds Organization.suspendedAt/suspendedReason and User.createdByUserId; backfills the creator of a service user from its service-user.created event)
-- Rollback: drop the three columns and the index; the backfill is idempotent and can run again.
ALTER TABLE "Organization" ADD COLUMN "suspendedAt" TIMESTAMP(3), ADD COLUMN "suspendedReason" TEXT;
ALTER TABLE "User" ADD COLUMN "createdByUserId" TEXT;
CREATE INDEX "User_createdByUserId_idx" ON "User"("createdByUserId");

UPDATE "User" u
SET "createdByUserId" = e."actorId"
FROM "EventLog" e
JOIN "User" a ON a.id = e."actorId" AND a.kind = 'Human'
WHERE e."actionKey" = 'service-user.created'
  AND e.outcome = 'SUCCEEDED'
  AND e."targetId" = u.id
  AND u.kind = 'Service'
  AND u."createdByUserId" IS NULL;
