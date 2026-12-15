-- classification: internal (removes dangling RolePermission.permissionId and roleId rows; restores CASCADE FKs if missing)
-- Rollback: none.
-- Dangling RolePermission rows survive parent deletes when the cascade foreign keys are missing.
-- Delete permissionId and roleId orphans, then restore CASCADE foreign keys if absent.
SET LOCAL lock_timeout = '5s';

DELETE FROM "RolePermission" rp
WHERE NOT EXISTS (SELECT 1 FROM "Permission" p WHERE p.id = rp."permissionId");

DELETE FROM "RolePermission" rp
WHERE NOT EXISTS (SELECT 1 FROM "OrganizationMemberRole" r WHERE r.id = rp."roleId");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RolePermission_permissionId_fkey') THEN
    ALTER TABLE "RolePermission"
      ADD CONSTRAINT "RolePermission_permissionId_fkey"
      FOREIGN KEY ("permissionId") REFERENCES "Permission"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'RolePermission_roleId_fkey') THEN
    ALTER TABLE "RolePermission"
      ADD CONSTRAINT "RolePermission_roleId_fkey"
      FOREIGN KEY ("roleId") REFERENCES "OrganizationMemberRole"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
