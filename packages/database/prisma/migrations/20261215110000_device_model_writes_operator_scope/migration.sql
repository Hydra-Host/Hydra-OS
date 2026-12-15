-- classification: internal (removes device-model:create, update and delete from every role outside the instance operator organization)
-- Rollback: none. A caller in the operator audience can grant the keys again to a role of the operator organization.
-- The keys are operator-scope: a tenant role cannot use them, and a stale row would block its Owner's dominance checks.
SET LOCAL lock_timeout = '5s';

DELETE FROM "RolePermission" rp
USING "Permission" p, "OrganizationMemberRole" r
WHERE rp."permissionId" = p.id
  AND rp."roleId" = r.id
  AND p."resource" = 'device-model'
  AND p."action" IN ('create', 'update', 'delete')
  AND NOT EXISTS (
    SELECT 1 FROM "Organization" o
    WHERE o.id = r."organizationId" AND o."isInstanceOperator" = true
  );
