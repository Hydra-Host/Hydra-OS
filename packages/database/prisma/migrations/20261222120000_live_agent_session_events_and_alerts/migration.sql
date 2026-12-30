-- classification: internal (device agent session opens, closes and refused handshakes with peer addresses, and the alerts graded from them)
-- Rollback: DROP TABLE "LiveAgentAlert", "AgentSessionEvent"; DROP TYPE "LiveAgentAlertSeverity", "AgentSessionEventKind"; it loses the session trail and the alert history.
SET LOCAL lock_timeout = '5s';

CREATE TYPE "AgentSessionEventKind" AS ENUM ('OPEN', 'CLOSE', 'REJECTED');

CREATE TYPE "LiveAgentAlertSeverity" AS ENUM ('SECURITY', 'OPS', 'NONE');

CREATE TABLE "AgentSessionEvent" (
    "id" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL,
    "zctrlInstanceId" TEXT NOT NULL,
    "kind" "AgentSessionEventKind" NOT NULL,
    "peerIp" TEXT,
    "bootId" TEXT,
    "planId" TEXT,
    "reason" TEXT,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AgentSessionEvent_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "LiveAgentAlert" (
    "id" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL,
    "planId" TEXT NOT NULL,
    "stepName" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL,
    "severity" "LiveAgentAlertSeverity" NOT NULL,
    "reason" TEXT NOT NULL,
    "escalated" BOOLEAN NOT NULL,
    "signals" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "LiveAgentAlert_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AgentSessionEvent_deviceId_occurredAt_idx" ON "AgentSessionEvent"("deviceId", "occurredAt");

CREATE INDEX "AgentSessionEvent_occurredAt_idx" ON "AgentSessionEvent"("occurredAt");

CREATE UNIQUE INDEX "LiveAgentAlert_planId_stepName_attempt_key" ON "LiveAgentAlert"("planId", "stepName", "attempt");

CREATE INDEX "LiveAgentAlert_deviceId_createdAt_idx" ON "LiveAgentAlert"("deviceId", "createdAt");

CREATE INDEX "LiveAgentAlert_zoneId_createdAt_idx" ON "LiveAgentAlert"("zoneId", "createdAt");
