import type { DeviceFacts, PluginDeviceFacts } from '@hydrahost/plugin-sdk';
import { Injectable } from '@nestjs/common';
import { ActiveRecordRegistry } from '@repo/active-record';
import type { Prisma } from '@repo/database';

declare module '@hydrahost/plugin-sdk' {
  /** A device's state, placement, hardware and listed prices; never a name, serial or address. */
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

const DEVICE_FACTS_SELECT = {
  role: true,
  status: true,
  zoneId: true,
  supplierId: true,
  architecture: true,
  createdAt: true,
  deviceModel: { select: { model: true, manufacturer: { select: { name: true } } } },
  server: {
    select: {
      id: true,
      serverRole: true,
      lifecycleStatus: true,
      powerStatus: true,
      teeCapable: true,
      teeEnabled: true,
      vpcCapable: true,
      ecoMode: true,
      isListed: true,
      isInterruptible: true,
      hourlyPrice: true,
      floorHourlyPrice: true,
    },
  },
  cpus: { select: { vendor: true, model: true, coreCount: true }, orderBy: { socketIndex: 'asc' } },
  gpus: { select: { vendor: true, model: true, architecture: true, memoryTotalMb: true }, orderBy: { index: 'asc' } },
  memoryConfig: { select: { totalSizeMb: true } },
  storageDrives: { select: { sizeBytes: true } },
} satisfies Prisma.DeviceSelect;

// Cross-tenant on purpose: the reader holds no request identity, like every host service token.
@Injectable()
export class HostPluginDeviceFacts implements PluginDeviceFacts {
  async read(deviceId: string): Promise<DeviceFacts | null> {
    const row = await ActiveRecordRegistry.client.device.findUnique({
      where: { id: deviceId },
      select: DEVICE_FACTS_SELECT,
    });
    if (!row) return null;
    const server = row.server;
    const cpu = row.cpus[0];
    const gpu = row.gpus[0];
    const cores = row.cpus.flatMap((c) => (c.coreCount === null ? [] : [c.coreCount]));
    return {
      serverId: server?.id ?? null,
      role: row.role,
      serverRole: server?.serverRole ?? null,
      status: row.status,
      lifecycleStatus: server?.lifecycleStatus ?? null,
      powerStatus: server?.powerStatus ?? null,
      zoneId: row.zoneId,
      supplierOrganizationId: row.supplierId,
      vendor: row.deviceModel?.manufacturer.name ?? null,
      model: row.deviceModel?.model ?? null,
      architecture: row.architecture,
      cpuVendor: cpu?.vendor ?? null,
      cpuModel: cpu?.model ?? null,
      cpuCount: row.cpus.length,
      cpuCores: cores.length ? cores.reduce((sum, n) => sum + n, 0) : null,
      gpuVendor: gpu?.vendor ?? null,
      gpuModel: gpu?.model ?? null,
      gpuArchitecture: gpu?.architecture ?? null,
      gpuCount: row.gpus.length,
      gpuMemoryMb: gpu?.memoryTotalMb ?? null,
      memoryMb: row.memoryConfig?.totalSizeMb ?? null,
      storageDriveCount: row.storageDrives.length,
      storageBytes: Number(row.storageDrives.reduce((sum, drive) => sum + drive.sizeBytes, 0n)),
      teeCapable: server?.teeCapable ?? null,
      teeEnabled: server?.teeEnabled ?? null,
      vpcCapable: server?.vpcCapable ?? null,
      ecoMode: server?.ecoMode ?? null,
      isListed: server?.isListed ?? null,
      isInterruptible: server?.isInterruptible ?? null,
      hourlyPrice: server?.hourlyPrice?.toNumber() ?? null,
      floorHourlyPrice: server?.floorHourlyPrice?.toNumber() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
