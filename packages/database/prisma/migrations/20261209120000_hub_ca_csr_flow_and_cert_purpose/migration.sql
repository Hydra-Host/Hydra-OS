-- Hub CA custody for a second purpose, "zctrl-tls" (additive; no existing row changes meaning).
--
-- The zone controller nginx server certificate is signed by a hub-held INTERMEDIATE under the Brokkr Root. The hub
-- generates the key and a CSR, the pki/brokkr owner signs the CSR once, and an owner installs the signed certificate.
-- So a HubX509Ca row of this purpose has no certificate while it is PENDING: the certificate columns become nullable
-- and the CSR and the verified chain get columns. Rows of the "nomad-client" purpose still carry all of them.

-- AlterTable: CSR and verified chain for the install flow; the certificate columns may be empty until installed.
ALTER TABLE "HubX509Ca" ADD COLUMN "csrPem" TEXT;
ALTER TABLE "HubX509Ca" ADD COLUMN "chainPem" TEXT;
ALTER TABLE "HubX509Ca" ALTER COLUMN "certificatePem" DROP NOT NULL;
ALTER TABLE "HubX509Ca" ALTER COLUMN "serialNumber" DROP NOT NULL;
ALTER TABLE "HubX509Ca" ALTER COLUMN "notBefore" DROP NOT NULL;
ALTER TABLE "HubX509Ca" ALTER COLUMN "notAfter" DROP NOT NULL;

-- An ACTIVE CA must carry its certificate and validity, and every row must carry a CSR or a certificate, so no row
-- is ever empty. Prisma cannot express CHECKs.
ALTER TABLE "HubX509Ca" ADD CONSTRAINT "HubX509Ca_active_has_certificate" CHECK (
    "status" <> 'ACTIVE' OR (
        "certificatePem" IS NOT NULL AND "serialNumber" IS NOT NULL AND "notBefore" IS NOT NULL AND "notAfter" IS NOT NULL
    )
);
ALTER TABLE "HubX509Ca" ADD CONSTRAINT "HubX509Ca_has_csr_or_certificate" CHECK (
    "csrPem" IS NOT NULL OR "certificatePem" IS NOT NULL
);

-- CreateEnum
CREATE TYPE "BridgeCertPurpose" AS ENUM ('NOMAD_MTLS', 'ZCTRL_TLS');

-- AlterTable: which certificate an issuance row records. Existing rows are Nomad mTLS certificates.
ALTER TABLE "BridgeNomadCertIssuance" ADD COLUMN "purpose" "BridgeCertPurpose" NOT NULL DEFAULT 'NOMAD_MTLS';

-- The reuse lookup is per bridge and purpose, newest first.
DROP INDEX IF EXISTS "BridgeNomadCertIssuance_bridgeId_issuedAt_idx";
CREATE INDEX "BridgeNomadCertIssuance_bridgeId_purpose_issuedAt_idx" ON "BridgeNomadCertIssuance"("bridgeId", "purpose", "issuedAt" DESC);
