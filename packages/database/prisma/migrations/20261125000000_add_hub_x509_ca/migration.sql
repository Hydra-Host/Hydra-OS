-- Hub X.509 CA custody (additive only): a dedicated, self-signed root CA the hub generates for one purpose (the Nomad
-- client certificates of zone controllers). The Nomad servers are configured to trust it; no other PKI does.
-- The private key is stored only KEK-wrapped (AES-256-GCM), never in plaintext.

-- CreateEnum
CREATE TYPE "HubX509CaStatus" AS ENUM ('PENDING', 'ACTIVE', 'RETIRED');

-- CreateTable
CREATE TABLE "HubX509Ca" (
    "id" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "HubX509CaStatus" NOT NULL DEFAULT 'PENDING',
    "keyAlgorithm" TEXT NOT NULL,
    "privateKeyWrapped" TEXT NOT NULL,
    "certificatePem" TEXT NOT NULL,
    "serialNumber" TEXT NOT NULL,
    "notBefore" TIMESTAMP(3) NOT NULL,
    "notAfter" TIMESTAMP(3) NOT NULL,
    "createdById" TEXT,
    "activatedById" TEXT,
    "retiredById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "activatedAt" TIMESTAMP(3),
    "retiredAt" TIMESTAMP(3),
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "HubX509Ca_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "HubX509Ca_purpose_status_activatedAt_idx" ON "HubX509Ca"("purpose", "status", "activatedAt" DESC);

-- At most one CA per purpose may wait for activation. The service serializes create with an advisory lock; this
-- index is the backstop if anything else writes to the table. Prisma cannot express partial indexes.
CREATE UNIQUE INDEX "HubX509Ca_one_pending_per_purpose" ON "HubX509Ca"("purpose") WHERE "status" = 'PENDING';

-- An ACTIVE CA must carry its activation time. A RETIRED row with no activatedAt is a pending CA that an owner
-- discarded before it was ever activated. (The certificate and its validity are NOT NULL columns: the root is
-- generated complete.) Prisma cannot express CHECKs.
ALTER TABLE "HubX509Ca" ADD CONSTRAINT "HubX509Ca_active_has_activation" CHECK (
    "status" <> 'ACTIVE' OR "activatedAt" IS NOT NULL
);

-- AlterTable: record which hub CA signed a Nomad client certificate (null for Vault-issued rows).
ALTER TABLE "BridgeNomadCertIssuance" ADD COLUMN "issuerCaId" TEXT;

-- AlterTable: fingerprint of the Nomad server CA chain delivered with a hub-signed cert (null for Vault-issued rows), so a
-- changed chain file re-delivers to the fleet.
ALTER TABLE "BridgeNomadCertIssuance" ADD COLUMN "serverCaChainSha256" TEXT;
