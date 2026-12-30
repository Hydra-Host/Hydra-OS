-- A multi-statement migration file executes inside a transaction, and CREATE INDEX
-- CONCURRENTLY cannot run in one. Do not add a second statement here.
CREATE INDEX CONCURRENTLY "Session_userId_idx" ON "Session"("userId");
