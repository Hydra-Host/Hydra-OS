-- classification: internal (removes the admin permission of the csv bulk upsert route, which moved to the hub api under bulk-upsert:write)
-- Rollback: none, the admin catalog no longer holds the key.
-- SET LOCAL scopes the timeout to this migration's transaction.
SET LOCAL lock_timeout = '5s';

-- RolePermission rows go with it through the cascade
DELETE FROM "Permission"
WHERE
  "resource" = 'admin.bulk-upsert'
  AND "action" = 'write';
