-- classification: internal (removes what the retired operator-bridge-requests plugin and its admin permissions left behind)
-- Rollback: none, the stored requests are deleted.
-- SET LOCAL scopes the timeout to this migration's transaction.
SET LOCAL lock_timeout = '5s';

DROP SCHEMA IF EXISTS "plugin_operator_bridge_requests" CASCADE;

DELETE FROM "_brokkr_plugin_migrations"
WHERE "plugin_id" = 'operator-bridge-requests';

-- RolePermission rows go with them through the cascade
DELETE FROM "Permission"
WHERE "resource" = 'admin.bridge-requests';
