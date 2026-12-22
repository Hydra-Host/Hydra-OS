-- classification: secret (plugin_config_revisions.document and .changes and plugin_config_pending.edits hold plugin setting values in plain text; author_email is personal data; plugin_config_boot_records is internal)
-- CreateTable
CREATE TABLE "plugin_config_revisions" (
    "number" SERIAL NOT NULL,
    "document" JSONB NOT NULL,
    "changes" JSONB NOT NULL,
    "author_id" TEXT,
    "author_email" TEXT,
    "applied_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "plugin_config_revisions_pkey" PRIMARY KEY ("number")
);

-- CreateTable
CREATE TABLE "plugin_config_pending" (
    "id" INTEGER NOT NULL DEFAULT 1,
    "base_revision" INTEGER,
    "edits" JSONB NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "updated_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "plugin_config_pending_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "plugin_config_boot_records" (
    "id" TEXT NOT NULL,
    "hostname" TEXT NOT NULL,
    "pid" INTEGER NOT NULL,
    "revision" INTEGER,
    "recovery" TEXT,
    "started_at" TIMESTAMPTZ NOT NULL,
    "last_seen_at" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "plugin_config_boot_records_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "plugin_config_boot_records_last_seen_at_idx" ON "plugin_config_boot_records"("last_seen_at");

