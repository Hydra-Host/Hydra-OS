-- Rollback: a code-only revert is schema-safe (older images ignore the columns); dropping them takes a new forward migration.
-- SET LOCAL scopes the timeout to this migration's transaction.
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "ZoneApprovalState" AS ENUM ('PENDING', 'APPROVED');

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN "zonesApprovedAt" TIMESTAMP(3);
ALTER TABLE "Organization" ADD COLUMN "zonesApprovedById" TEXT;

-- AlterTable
ALTER TABLE "Zone" ADD COLUMN "approvalState" "ZoneApprovalState" NOT NULL DEFAULT 'APPROVED';
ALTER TABLE "Zone" ADD COLUMN "approvedAt" TIMESTAMP(3);
ALTER TABLE "Zone" ADD COLUMN "approvedById" TEXT;

-- CreateIndex
CREATE INDEX "Zone_approvalState_idx" ON "Zone"("approvalState");
