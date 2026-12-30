-- classification: internal (the id of the health check run that wrote each device health row; no payload)
-- Rollback: additive, so a code-only revert is schema-safe; the reverted code never reads the column. To undo the schema, drop the index DeviceHealthCheck_deviceId_jobId_key, then the column jobId.
-- prisma migrate deploy runs this file as one implicit transaction, which scopes SET LOCAL to it.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "DeviceHealthCheck" ADD COLUMN "jobId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "DeviceHealthCheck_deviceId_jobId_key" ON "DeviceHealthCheck"("deviceId", "jobId");
