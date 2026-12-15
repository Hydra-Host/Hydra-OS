-- CreateEnum
CREATE TYPE "WorkloadSecretSource" AS ENUM ('VAULT', 'NOMAD_VARIABLES');

-- AlterTable
-- Additive: every existing row gets VAULT, which keeps its zone controller jobs reading Vault as before.
ALTER TABLE "ZoneBridgeSetup" ADD COLUMN     "workloadSecretSource" "WorkloadSecretSource" NOT NULL DEFAULT 'VAULT';
