-- classification: internal (a key from before the operator-scope marker loses operator scope; re-scope it from a staff session to grant it again)
-- Rollback: none. The NULL rows cannot be told apart from false afterwards; list them before deploy.
SET LOCAL lock_timeout = '5s';

UPDATE "apikey" SET "operatorScopeGranted" = false WHERE "operatorScopeGranted" IS NULL;

ALTER TABLE "apikey" ALTER COLUMN "operatorScopeGranted" SET NOT NULL;
