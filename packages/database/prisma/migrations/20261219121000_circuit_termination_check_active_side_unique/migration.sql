-- A failed or cancelled CONCURRENTLY build leaves an INVALID index that IF NOT EXISTS then skips. Stop here unless the
-- partial index is valid, so the next migration never drops the only uniqueness on a circuit side.
DO $$
BEGIN
  IF NOT COALESCE(
    (SELECT indisvalid FROM pg_index
      WHERE indexrelid = to_regclass('"CircuitTermination_active_circuitId_termSide_unique"')),
    false
  ) THEN
    RAISE EXCEPTION 'CircuitTermination_active_circuitId_termSide_unique is missing or invalid: drop it with DROP INDEX CONCURRENTLY, mark 20261219120900_circuit_termination_active_side_unique and this migration rolled back, and deploy again';
  END IF;
END $$;
