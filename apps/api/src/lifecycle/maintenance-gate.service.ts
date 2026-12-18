import { ConflictException, Injectable } from '@nestjs/common';
import { PrismaClient } from 'src/prisma/prisma.client';
import { activeMaintenanceNotice } from './maintenance-notice';

@Injectable()
export class MaintenanceGateService {
  constructor(private readonly prisma: PrismaClient) {}

  async assertDeviceNotUnderMaintenance(deviceId: string): Promise<void> {
    const message = await this.activeWindowMessage(deviceId);
    if (message) throw new ConflictException(message);
  }

  /** Customer-facing message of the device's or its zone's active window, or null when neither is under maintenance. */
  async activeWindowMessage(deviceId: string): Promise<string | null> {
    const device = await this.prisma.device.findUnique({ where: { id: deviceId }, select: { zoneId: true } });

    const [deviceWindow, zoneWindow] = await Promise.all([
      this.prisma.deviceMaintenance.findFirst({
        where: { deviceId, disabledAt: null },
        orderBy: { enabledAt: 'desc' },
        select: { message: true },
      }),
      device?.zoneId
        ? this.prisma.zoneMaintenance.findFirst({
            where: { zoneId: device.zoneId, disabledAt: null },
            orderBy: { enabledAt: 'desc' },
            select: { message: true },
          })
        : null,
    ]);
    return activeMaintenanceNotice(deviceWindow, zoneWindow)?.message ?? null;
  }
}
