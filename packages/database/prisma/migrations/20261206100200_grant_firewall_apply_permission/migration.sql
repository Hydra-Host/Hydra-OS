-- The role seed grants a preset only to an empty role, so admin.firewall:apply never reached existing roles.
-- Description matches the admin permission catalog, so the row equals what the permission seed writes.
INSERT INTO "Permission" ("id", "resource", "action", "description", "createdAt")
VALUES
  (gen_random_uuid(), 'admin.firewall', 'apply', 'Apply the hub firewall plan to a connected zone controller over the agent channel', now())
ON CONFLICT ("resource", "action") DO NOTHING;

-- Hydra Owner: org roles that hold organization:manage-owners.
-- Only the Hydra seed makes a system hydra-pending role, so customer roles never get an admin key.
INSERT INTO "RolePermission" ("id", "roleId", "permissionId")
SELECT gen_random_uuid(), r.id, p.id
FROM "OrganizationMemberRole" r
CROSS JOIN "Permission" p
WHERE p."resource" = 'admin.firewall' AND p."action" = 'apply'
  AND r."isSystem" = false AND r."organizationId" IS NOT NULL
  AND r."archivedAt" IS NULL
  AND EXISTS (
    SELECT 1
    FROM "OrganizationMemberRole" pending
    WHERE pending."organizationId" = r."organizationId"
      AND pending."slug" = 'hydra-pending'
      AND pending."isSystem" = true
      AND pending."archivedAt" IS NULL
  )
  AND EXISTS (
    SELECT 1 FROM "RolePermission" rp
    JOIN "Permission" mo ON mo.id = rp."permissionId"
    WHERE rp."roleId" = r.id AND mo."resource" = 'organization' AND mo."action" = 'manage-owners'
  )
ON CONFLICT ("roleId", "permissionId") DO NOTHING;

-- Hydra Admin: the seeded org role with slug hydra-admin.
INSERT INTO "RolePermission" ("id", "roleId", "permissionId")
SELECT gen_random_uuid(), r.id, p.id
FROM "OrganizationMemberRole" r
CROSS JOIN "Permission" p
WHERE p."resource" = 'admin.firewall' AND p."action" = 'apply'
  AND r."isSystem" = false AND r."organizationId" IS NOT NULL
  AND r."archivedAt" IS NULL
  AND r."slug" = 'hydra-admin'
  AND EXISTS (
    SELECT 1
    FROM "OrganizationMemberRole" pending
    WHERE pending."organizationId" = r."organizationId"
      AND pending."slug" = 'hydra-pending'
      AND pending."isSystem" = true
      AND pending."archivedAt" IS NULL
  )
ON CONFLICT ("roleId", "permissionId") DO NOTHING;
