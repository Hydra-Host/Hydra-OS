-- classification: internal (lookup identifiers that two devices of one zone report, and which device kept the pointer)
-- Rollback: DROP TABLE "DeviceIdentifierConflict"; it loses the open conflict rows (enforced = false) that staff must triage.
CREATE TABLE "DeviceIdentifierConflict" (
    "id" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL,
    "pointerKey" TEXT NOT NULL,
    "ownerDeviceId" TEXT NOT NULL,
    "claimantDeviceId" TEXT NOT NULL,
    "enforced" BOOLEAN NOT NULL,
    "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "DeviceIdentifierConflict_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "DeviceIdentifierConflict_zoneId_pointerKey_claimantDeviceId_key" ON "DeviceIdentifierConflict"("zoneId", "pointerKey", "claimantDeviceId");

CREATE INDEX "DeviceIdentifierConflict_ownerDeviceId_resolvedAt_idx" ON "DeviceIdentifierConflict"("ownerDeviceId", "resolvedAt");

CREATE INDEX "DeviceIdentifierConflict_claimantDeviceId_resolvedAt_idx" ON "DeviceIdentifierConflict"("claimantDeviceId", "resolvedAt");
