-- One statement per file so CONCURRENTLY runs outside a transaction, see 20260825000000.
CREATE INDEX CONCURRENTLY "Notification_createdAt_id_idx" ON "Notification"("createdAt", "id");
