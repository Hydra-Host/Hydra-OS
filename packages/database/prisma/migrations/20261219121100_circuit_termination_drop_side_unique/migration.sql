-- The only statement in its file, so Prisma runs it outside a transaction block; the partial index built just before takes over.
DROP INDEX CONCURRENTLY IF EXISTS "CircuitTermination_circuitId_termSide_key";
