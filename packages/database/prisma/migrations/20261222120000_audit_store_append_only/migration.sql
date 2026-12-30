-- classification: internal (adds triggers only; no table holds new data)
--
-- Keeps "EventLog", "Changelog" and "AdminActivityLog" append-only. INSERT is untouched. An UPDATE, DELETE or
-- TRUNCATE is refused with SQLSTATE 42501, except that the retention sweep may delete an "EventLog" row older than
-- 365 days (the floor in EVENT_LOG_RETENTION_FLOOR_DAYS of @repo/database).
-- The guard refuses every role but a superuser, who is exempt. A table owner is refused too, but can lift the guard by
-- disabling the triggers, so a deployment whose runtime role is a superuser or an owner cannot rely on it.
-- A later migration that must edit these rows disables the guard triggers inside that migration.
-- Rollback: DROP TRIGGER the six triggers below, then DROP FUNCTION audit_store_write_guard(); no data changes.

SET LOCAL lock_timeout = '5s';
-- Same order as a hub transaction, which writes "Changelog" before "EventLog", so the two cannot deadlock.
LOCK TABLE "Changelog", "EventLog", "AdminActivityLog" IN SHARE ROW EXCLUSIVE MODE;

-- The pinned search_path keeps a session's own objects from standing in for catalog names the guard uses.
CREATE FUNCTION audit_store_write_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = current_user AND rolsuper) THEN
    IF TG_OP = 'UPDATE' THEN
      RETURN NEW;
    ELSIF TG_OP = 'DELETE' THEN
      RETURN OLD;
    END IF;
    RETURN NULL;
  END IF;

  -- "createdAt" is timestamp without time zone and holds UTC, so compare against UTC, not the session zone.
  IF TG_OP = 'DELETE'
     AND TG_TABLE_NAME = 'EventLog'
     AND OLD."createdAt" < (now() AT TIME ZONE 'UTC') - interval '365 days' THEN
    RETURN OLD;
  END IF;

  RAISE EXCEPTION '"%" is append-only', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER "EventLog_append_only_rows"
  BEFORE UPDATE OR DELETE ON "EventLog"
  FOR EACH ROW EXECUTE FUNCTION audit_store_write_guard();
CREATE TRIGGER "EventLog_append_only_truncate"
  BEFORE TRUNCATE ON "EventLog"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_store_write_guard();

CREATE TRIGGER "Changelog_append_only_rows"
  BEFORE UPDATE OR DELETE ON "Changelog"
  FOR EACH ROW EXECUTE FUNCTION audit_store_write_guard();
CREATE TRIGGER "Changelog_append_only_truncate"
  BEFORE TRUNCATE ON "Changelog"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_store_write_guard();

CREATE TRIGGER "AdminActivityLog_append_only_rows"
  BEFORE UPDATE OR DELETE ON "AdminActivityLog"
  FOR EACH ROW EXECUTE FUNCTION audit_store_write_guard();
CREATE TRIGGER "AdminActivityLog_append_only_truncate"
  BEFORE TRUNCATE ON "AdminActivityLog"
  FOR EACH STATEMENT EXECUTE FUNCTION audit_store_write_guard();

-- ALWAYS keeps the guard firing in a session whose session_replication_role is replica.
ALTER TABLE "EventLog" ENABLE ALWAYS TRIGGER "EventLog_append_only_rows";
ALTER TABLE "EventLog" ENABLE ALWAYS TRIGGER "EventLog_append_only_truncate";
ALTER TABLE "Changelog" ENABLE ALWAYS TRIGGER "Changelog_append_only_rows";
ALTER TABLE "Changelog" ENABLE ALWAYS TRIGGER "Changelog_append_only_truncate";
ALTER TABLE "AdminActivityLog" ENABLE ALWAYS TRIGGER "AdminActivityLog_append_only_rows";
ALTER TABLE "AdminActivityLog" ENABLE ALWAYS TRIGGER "AdminActivityLog_append_only_truncate";
