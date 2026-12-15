-- AlterTable
-- Additive: the zone's Redis credential (the zone controller's redis_url, prefix and at-rest encryption key), each an
-- AtRestEncryptor envelope under ZONE_SECRETS_AT_REST_KEY like the other secret columns. Every existing row gets NULL
-- until the hub provisions the zone's Redis ACL or an operator runs the backfill.
ALTER TABLE "ZoneBridgeSetup"
  ADD COLUMN "redisUrlEncrypted" TEXT,
  ADD COLUMN "redisPrefixEncrypted" TEXT,
  ADD COLUMN "redisEncryptionKeyEncrypted" TEXT;

-- All three or none, and none once the record is revoked: a half-written credential or one that outlives the zone
-- is a corrupt state, not a value to repair at read time.
ALTER TABLE "ZoneBridgeSetup" ADD CONSTRAINT "ZoneBridgeSetup_redis_credential_check" CHECK (
  ("redisUrlEncrypted" IS NULL AND "redisPrefixEncrypted" IS NULL AND "redisEncryptionKeyEncrypted" IS NULL)
  OR
  ("revokedAt" IS NULL
    AND "redisUrlEncrypted" IS NOT NULL AND "redisPrefixEncrypted" IS NOT NULL
    AND "redisEncryptionKeyEncrypted" IS NOT NULL)
);
