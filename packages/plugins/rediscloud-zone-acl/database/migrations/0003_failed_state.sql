ALTER TABLE plugin_rediscloud_zone_acl.zone_acl_ledger
  DROP CONSTRAINT zone_acl_ledger_state_check;

ALTER TABLE plugin_rediscloud_zone_acl.zone_acl_ledger
  ADD CONSTRAINT zone_acl_ledger_state_check
    CHECK (state IN ('pending', 'active', 'torn_down', 'failed'));
