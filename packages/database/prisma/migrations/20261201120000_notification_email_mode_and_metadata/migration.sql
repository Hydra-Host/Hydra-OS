-- classification: internal (Notification.severity/details and NotificationPreference.emailMode)
-- Rollback: additive, so a code-only revert is schema-safe (older images ignore severity/details/emailMode and NotificationService reconciles legacy email disagreements on read/write); precede any future email column drop with a re-sync UPDATE, and drop columns/types via a new forward migration.
-- SET LOCAL scopes the timeout to this migration's transaction.
SET LOCAL lock_timeout = '5s';

-- CreateEnum
CREATE TYPE "NotificationSeverity" AS ENUM ('error', 'warning');

-- CreateEnum
CREATE TYPE "NotificationEmailMode" AS ENUM ('all', 'urgent_only', 'off');

-- AlterTable
ALTER TABLE "Notification" ADD COLUMN     "severity" "NotificationSeverity",
ADD COLUMN     "details" JSONB;

-- AlterTable
ALTER TABLE "NotificationPreference" ADD COLUMN     "emailMode" "NotificationEmailMode" NOT NULL DEFAULT 'all';

-- Backfill existing disabled-email rows so emailMode agrees with email = false.
UPDATE "NotificationPreference" SET "emailMode" = 'off' WHERE "email" = false AND "emailMode" <> 'off';
