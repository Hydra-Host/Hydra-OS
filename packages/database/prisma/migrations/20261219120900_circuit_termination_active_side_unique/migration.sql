-- The only statement in its file, so Prisma runs it outside a transaction block and the build never blocks writes.
-- A failed or cancelled build leaves an INVALID index: DROP INDEX CONCURRENTLY it before a re-run, or the next one stops.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "CircuitTermination_active_circuitId_termSide_unique" ON "CircuitTermination"("circuitId", "termSide") WHERE "deletedAt" IS NULL;
