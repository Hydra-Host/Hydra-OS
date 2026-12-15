-- Zone network-apply runs: per-bridge verdicts for a zone-wide netplan fan-out.
-- classification: internal — zone/bridge identifiers, statuses and reasons only; no payload,
-- config bytes, or secrets. Rollback: drop the two tables, then the three enum types.

-- CreateEnum
CREATE TYPE "ZoneNetworkApplyTrigger" AS ENUM ('MANUAL');

-- CreateEnum
CREATE TYPE "ZoneNetworkApplyRunStatus" AS ENUM ('RUNNING', 'COMPLETED', 'HALTED', 'FAILED', 'INTERRUPTED');

-- CreateEnum
CREATE TYPE "ZoneNetworkApplyBridgeStatus" AS ENUM (
    'PENDING',
    'RUNNING',
    'STAGED',
    'CONFIRMED',
    'REVERTED',
    'UNKNOWN',
    'SKIPPED',
    'FAILED'
);

-- CreateTable
CREATE TABLE "ZoneNetworkApplyRun" (
    "id" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL,
    "trigger" "ZoneNetworkApplyTrigger" NOT NULL DEFAULT 'MANUAL',
    "dryRun" BOOLEAN NOT NULL DEFAULT false,
    "status" "ZoneNetworkApplyRunStatus" NOT NULL DEFAULT 'RUNNING',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "endedAt" TIMESTAMP(3),
    "stopReason" TEXT,
    "lastProgressAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ZoneNetworkApplyRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ZoneNetworkApplyBridge" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "bridgeId" TEXT NOT NULL,
    "bridgeName" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "status" "ZoneNetworkApplyBridgeStatus" NOT NULL DEFAULT 'PENDING',
    "reason" TEXT,
    "startedAt" TIMESTAMP(3),
    "endedAt" TIMESTAMP(3),

    CONSTRAINT "ZoneNetworkApplyBridge_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ZoneNetworkApplyRun_zoneId_startedAt_idx" ON "ZoneNetworkApplyRun"("zoneId", "startedAt" DESC);

-- CreateIndex
CREATE INDEX "ZoneNetworkApplyRun_status_lastProgressAt_idx" ON "ZoneNetworkApplyRun"("status", "lastProgressAt");

-- CreateIndex
CREATE UNIQUE INDEX "ZoneNetworkApplyBridge_runId_position_key" ON "ZoneNetworkApplyBridge"("runId", "position");

-- AddForeignKey
ALTER TABLE "ZoneNetworkApplyBridge" ADD CONSTRAINT "ZoneNetworkApplyBridge_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ZoneNetworkApplyRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
