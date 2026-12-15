-- classification: internal (host network topology: per-device unrendered interface names and provenance of VLAN rows)

-- CreateTable
CREATE TABLE "NetworkFactReport" (
    "deviceId" TEXT NOT NULL,
    "unrenderedLinks" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "collectedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "NetworkFactReport_pkey" PRIMARY KEY ("deviceId")
);

-- AddForeignKey
ALTER TABLE "NetworkFactReport" ADD CONSTRAINT "NetworkFactReport_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE;
