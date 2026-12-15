-- CreateEnum
CREATE TYPE "BridgeCommissioningTrigger" AS ENUM ('ON_CONNECT', 'RERUN', 'ROTATION');
-- CreateEnum
CREATE TYPE "BridgeCommissioningOutcome" AS ENUM ('COMPLETE', 'FAILED', 'INTERRUPTED');
-- CreateTable
CREATE TABLE "BridgeCommissioningRun" (
    "id" UUID NOT NULL,
    "bridgeId" TEXT NOT NULL,
    "trigger" "BridgeCommissioningTrigger" NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL,
    "endedAt" TIMESTAMP(3),
    "outcome" "BridgeCommissioningOutcome",
    "delivered" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "failureReason" TEXT,
    "interruptedAt" TIMESTAMP(3),
    "agentVersion" TEXT,
    "bundleSha" TEXT,
    "correlationId" TEXT,
    "jobs" JSONB NOT NULL DEFAULT '[]',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BridgeCommissioningRun_pkey" PRIMARY KEY ("id")
);
-- CreateTable
CREATE TABLE "BridgeCommissioningRunEvent" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "runId" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "type" TEXT NOT NULL,
    "operation" TEXT,
    "status" TEXT,
    "reason" TEXT,
    "steps" JSONB,
    "ts" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "BridgeCommissioningRunEvent_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE INDEX "BridgeCommissioningRun_bridgeId_startedAt_idx" ON "BridgeCommissioningRun"("bridgeId", "startedAt" DESC);
-- CreateIndex
CREATE INDEX "BridgeCommissioningRunEvent_runId_seq_idx" ON "BridgeCommissioningRunEvent"("runId", "seq");
-- AddForeignKey
ALTER TABLE "BridgeCommissioningRunEvent" ADD CONSTRAINT "BridgeCommissioningRunEvent_runId_fkey" FOREIGN KEY ("runId") REFERENCES "BridgeCommissioningRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;
