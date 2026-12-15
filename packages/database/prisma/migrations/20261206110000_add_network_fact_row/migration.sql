-- classification: internal (host network topology: provenance over interface, address, prefix, gateway and VLAN rows)

-- CreateEnum
CREATE TYPE "NetworkFactObjectType" AS ENUM ('INTERFACE', 'IP_ADDRESS', 'PREFIX', 'GATEWAY', 'VLAN');

-- CreateTable
CREATE TABLE "NetworkFactRow" (
    "id" TEXT NOT NULL,
    "deviceId" TEXT NOT NULL,
    "objectType" "NetworkFactObjectType" NOT NULL,
    "objectId" TEXT NOT NULL,
    "recordedUpdatedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NetworkFactRow_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "NetworkFactRow_deviceId_idx" ON "NetworkFactRow"("deviceId");

-- CreateIndex
CREATE UNIQUE INDEX "NetworkFactRow_objectType_objectId_key" ON "NetworkFactRow"("objectType", "objectId");

-- AddForeignKey
ALTER TABLE "NetworkFactRow" ADD CONSTRAINT "NetworkFactRow_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;

