-- prisma migrate deploy runs this file as one implicit transaction, which scopes SET LOCAL to it.
-- Rollback: additive, so a code-only revert is schema-safe; the reverted code reads its own device type sets again.
-- Deploy the hub before the zone controllers: a zone controller of this release boots a record without the list with no quirk.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "DeviceModel" ADD COLUMN IF NOT EXISTS "liveKernelParams" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- the two quirks the zone controller held in code until now
UPDATE "DeviceModel"
SET "liveKernelParams" = ARRAY['pci=realloc=off']
WHERE "slug" = 'poweredge-xe9780'
AND "liveKernelParams" = ARRAY[]::TEXT[];

UPDATE "DeviceModel"
SET "liveKernelParams" = ARRAY['pci=noats']
WHERE "slug" = 'poweredge-xe9680'
AND "liveKernelParams" = ARRAY[]::TEXT[];
