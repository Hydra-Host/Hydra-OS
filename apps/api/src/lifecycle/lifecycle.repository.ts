import { Injectable } from '@nestjs/common';
import type { OperatingSystemSlug } from '@repo/api-client';
import { ServerLifecycleStatus } from '@repo/database';
import { hardwareSummaryInclude } from '@repo/device-domain';
import { LayerRecord } from '@repo/layers';
import { PrismaClient } from 'src/prisma/prisma.client';

@Injectable()
export class LifecycleRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async fetchReprovisionableDevice(
    deviceId: string,
    sshKeyIds: string[],
    operatingSystemSlug: OperatingSystemSlug,
    organizationId: string,
  ) {
    const [device, sshKeys] = await this.prisma.$transaction([
      this.prisma.device.findUnique({
        where: { id: deviceId },
        include: {
          server: {
            include: {
              deployments: { where: { endDate: null }, include: { customer: true } },
            },
          },
          gpus: hardwareSummaryInclude.gpus,
          storageDrives: true,
        },
      }),
      this.prisma.sshKeys.findMany({
        where: {
          id: { in: sshKeyIds },
          dateDeleted: null,
          user: { members: { some: { organizationId, deletedAt: null } } },
        },
      }),
    ]);
    const baseLayer = await LayerRecord.findBySlug(operatingSystemSlug);

    return { device, sshKeys, baseLayer };
  }

  async fetchProvisionableDevice(
    deviceId: string,
    sshKeyIds: string[],
    operatingSystemSlug: OperatingSystemSlug,
    organizationId: string,
  ) {
    const [device, sshKeys] = await this.prisma.$transaction([
      this.prisma.device.findUnique({
        where: {
          id: deviceId,
          server: {
            lifecycleStatus: ServerLifecycleStatus.INVENTORY,
            deployments: { none: { endDate: null } },
          },
        },
        include: {
          storageDrives: true,
          gpus: hardwareSummaryInclude.gpus,
          server: { select: { teeCapable: true } },
        },
      }),
      this.prisma.sshKeys.findMany({
        where: {
          id: { in: sshKeyIds },
          dateDeleted: null,
          user: { members: { some: { organizationId, deletedAt: null } } },
        },
      }),
    ]);
    const baseLayer = await LayerRecord.findBySlug(operatingSystemSlug);

    return { device, sshKeys, baseLayer };
  }

  async fetchSshPublicKeys(sshKeyIds: string[], organizationId: string): Promise<string[]> {
    const keys = await this.prisma.sshKeys.findMany({
      where: {
        id: { in: sshKeyIds },
        dateDeleted: null,
        user: { members: { some: { organizationId, deletedAt: null } } },
      },
      select: { key: true },
    });
    return keys.map((k) => k.key);
  }

  async fetchStorageDrives(deviceId: string) {
    return this.prisma.storageDrive.findMany({ where: { deviceId } });
  }
}
