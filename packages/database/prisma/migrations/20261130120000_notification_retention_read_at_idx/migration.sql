-- One statement per file so CONCURRENTLY runs outside a transaction, see 20260825000000.
CREATE INDEX CONCURRENTLY "Notification_retention_readAt_idx" ON "Notification"("readAt") WHERE visible = true AND "readAt" IS NOT NULL;
