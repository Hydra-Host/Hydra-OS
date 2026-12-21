-- prisma migrate deploy runs this file as one implicit transaction, which scopes SET LOCAL to it.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Rack" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
ALTER TABLE "DeviceRackAssignment" ADD COLUMN IF NOT EXISTS "deletedAt" TIMESTAMP(3);
