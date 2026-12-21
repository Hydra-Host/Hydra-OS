-- classification: internal (reveal grants hold staff identities and reasons; key tombstones hold key prefixes and scope text, never the key hash; enrollment history holds superseded zone public keys)
-- Rollback: drop the trigger hydraos_api_key_revocation and the function hydraos_record_api_key_revocation, then the three tables and the two audit columns. The enum value REVEAL_FAILED stays.

ALTER TYPE "DeviceSecretAuditEventType" ADD VALUE 'REVEAL_FAILED';

ALTER TABLE "DeviceSecretAuditEvent" ADD COLUMN "onBehalfOf" JSONB,
ADD COLUMN "grantId" TEXT;

CREATE INDEX "DeviceSecretAuditEvent_grantId_idx" ON "DeviceSecretAuditEvent"("grantId");

CREATE TABLE "SecretRevealGrant" (
    "id" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "requestedById" TEXT NOT NULL,
    "requestedByEmail" TEXT NOT NULL,
    "approvedById" TEXT,
    "approvedByEmail" TEXT,
    "approvedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),
    "revokedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SecretRevealGrant_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ApiKeyRevocation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "keyId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "organizationId" TEXT,
    "name" TEXT,
    "start" TEXT,
    "permissions" TEXT,
    "operatorScopeGranted" BOOLEAN NOT NULL,
    "enabled" BOOLEAN NOT NULL,
    "expiresAt" TIMESTAMP(3),
    "keyCreatedAt" TIMESTAMP(3) NOT NULL,
    "lastRequest" TIMESTAMP(3),
    "expired" BOOLEAN NOT NULL,
    "actorId" TEXT,
    "actorType" TEXT,
    "revokedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApiKeyRevocation_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ZoneEnrollmentGeneration" (
    "id" TEXT NOT NULL,
    "zoneId" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "zonePub" BYTEA NOT NULL,
    "enrolledAt" TIMESTAMP(3) NOT NULL,
    "consumedTokenId" TEXT,
    "supersededAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ZoneEnrollmentGeneration_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "SecretRevealGrant_zoneId_expiresAt_idx" ON "SecretRevealGrant"("zoneId", "expiresAt");

CREATE INDEX "SecretRevealGrant_requestedById_createdAt_idx" ON "SecretRevealGrant"("requestedById", "createdAt");

CREATE INDEX "ApiKeyRevocation_keyId_idx" ON "ApiKeyRevocation"("keyId");

CREATE INDEX "ApiKeyRevocation_userId_revokedAt_idx" ON "ApiKeyRevocation"("userId", "revokedAt");

CREATE INDEX "ApiKeyRevocation_organizationId_revokedAt_idx" ON "ApiKeyRevocation"("organizationId", "revokedAt");

CREATE UNIQUE INDEX "ZoneEnrollmentGeneration_zoneId_generation_key" ON "ZoneEnrollmentGeneration"("zoneId", "generation");

ALTER TABLE "SecretRevealGrant" ADD CONSTRAINT "SecretRevealGrant_approval" CHECK (
    ("approvedAt" IS NULL AND "approvedById" IS NULL AND "expiresAt" IS NULL)
    OR (
        "approvedAt" IS NOT NULL
        AND "approvedById" IS NOT NULL
        AND "approvedById" <> "requestedById"
        AND "expiresAt" IS NOT NULL
        AND "expiresAt" > "approvedAt"
        AND "expiresAt" <= "approvedAt" + interval '24 hours'
    )
);

CREATE OR REPLACE FUNCTION public.hydraos_record_api_key_revocation()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
BEGIN
    INSERT INTO "ApiKeyRevocation" (
        "id", "keyId", "userId", "organizationId", "name", "start", "permissions",
        "operatorScopeGranted", "enabled", "expiresAt", "keyCreatedAt", "lastRequest",
        "expired", "actorId", "actorType", "revokedAt"
    ) VALUES (
        gen_random_uuid(), OLD."id", OLD."userId", OLD."organizationId", OLD."name", OLD."start", OLD."permissions",
        OLD."operatorScopeGranted", OLD."enabled", OLD."expiresAt", OLD."createdAt", OLD."lastRequest",
        OLD."expiresAt" IS NOT NULL AND OLD."expiresAt" < CURRENT_TIMESTAMP,
        NULLIF(current_setting('brokkr.actor_id', true), ''),
        NULLIF(current_setting('brokkr.actor_type', true), ''),
        CURRENT_TIMESTAMP
    );
    RETURN OLD;
END;
$function$;

CREATE TRIGGER hydraos_api_key_revocation BEFORE DELETE ON "apikey"
FOR EACH ROW EXECUTE FUNCTION public.hydraos_record_api_key_revocation();
