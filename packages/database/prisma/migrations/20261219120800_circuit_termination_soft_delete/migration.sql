-- prisma migrate deploy runs this file as one implicit transaction, which scopes SET LOCAL to it.
-- Rollback: additive, so a code-only revert is schema-safe; rows soft deleted meanwhile show up again.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "CircuitTermination" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
