-- classification: internal (Pdu.switchable: whether the PDU has a web UI that manages outlets; null = unknown)
-- Rollback: additive, so a code-only revert is schema-safe (older images ignore the column); dropping it takes a new forward migration and loses the imported flags.
-- SET LOCAL scopes the timeout to this migration's transaction.
SET LOCAL lock_timeout = '5s';

-- AlterTable
ALTER TABLE "Pdu" ADD COLUMN     "switchable" BOOLEAN;
