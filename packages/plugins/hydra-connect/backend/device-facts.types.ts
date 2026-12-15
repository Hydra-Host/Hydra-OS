// Copy of the DeviceFacts fields core declares in apps/api/src/plugin-host/host-plugin-device-facts.ts (augmentations
// don't cross projects). apps/api's hydra-connect-event-mirror.spec.ts rejects a copied field whose type differs.
declare module '@hydrahost/plugin-sdk' {
  interface DeviceFacts {
    serverId: string | null;
    role: string | null;
    serverRole: string | null;
    status: string;
    lifecycleStatus: string | null;
    powerStatus: string | null;
    zoneId: string | null;
    supplierOrganizationId: string | null;
    vendor: string | null;
    model: string | null;
    architecture: string | null;
    cpuVendor: string | null;
    /** The first CPU socket. */
    cpuModel: string | null;
    cpuCount: number;
    cpuCores: number | null;
    gpuVendor: string | null;
    /** The first GPU. */
    gpuModel: string | null;
    gpuArchitecture: string | null;
    gpuCount: number;
    gpuMemoryMb: number | null;
    memoryMb: number | null;
    storageDriveCount: number;
    storageBytes: number;
    teeCapable: string | null;
    teeEnabled: boolean | null;
    vpcCapable: boolean | null;
    ecoMode: boolean | null;
    isListed: boolean | null;
    isInterruptible: boolean | null;
    hourlyPrice: number | null;
    floorHourlyPrice: number | null;
    /** When the device was added to the hub, ISO 8601. */
    createdAt: string;
  }
}

export {};
