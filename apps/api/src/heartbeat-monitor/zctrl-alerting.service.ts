import { PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DeviceRole } from '@repo/database';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZCTRL_OFFLINE_ALERT_AFTER_MS, formatZone } from './heartbeat-monitor.constants';

interface ZctrlPresenceRow {
  isOnline: boolean;
  lastSeenAt: Date | null;
  lastOfflineAt: Date | null;
  offlineAlertSentAt: Date | null;
  bridgeVersion: string | null;
}

interface ZctrlDeviceRow {
  id: string;
  name: string | null;
  zoneId: string | null;
  zone: { name: string } | null;
  maintenance: { id: string }[];
  /** The Prisma relation keeps its name until the database phase. */
  bridge: ZctrlPresenceRow | null;
}

// Zone-controller-level companion to ZoneAlertingService: materializes per-controller presence
// (Bridge.isOnline/lastSeenAt/lastOfflineAt) from the sweep and emits bridge.alert.
@Injectable()
export class ZctrlAlertingService {
  private readonly hydraHostEnv: string;

  constructor(
    private readonly prisma: PrismaClient,
    @Inject(PLUGIN_EVENT_BUS)
    private readonly eventBus: PluginEventBus,
    private readonly configService: ConfigService,
    @Logger(ZctrlAlertingService.name) private readonly logger: LoggerService,
  ) {
    // Same non-prod alert gate as ZoneAlertingService (HH_ENV unset on self-hosted BOSS).
    this.hydraHostEnv = this.configService.get<string>('HH_ENV') ?? 'local';
  }

  // `present` is the sweep's live view: zoneId -> instanceIds with a presence key this tick.
  // Only ever-seen zone controllers (lastSeenAt set) participate — CRUD-only rows never alert.
  async reconcileZctrlPresence(present: Map<string, Set<string>>): Promise<void> {
    const devices: ZctrlDeviceRow[] = await this.prisma.device.findMany({
      where: {
        role: DeviceRole.Bridge,
        deletedAt: null,
        zoneId: { not: null },
        bridge: { is: { lastSeenAt: { not: null } } },
      },
      select: {
        id: true,
        name: true,
        zoneId: true,
        zone: { select: { name: true } },
        maintenance: { where: { disabledAt: null }, select: { id: true }, take: 1 },
        bridge: {
          select: {
            isOnline: true,
            lastSeenAt: true,
            lastOfflineAt: true,
            offlineAlertSentAt: true,
            bridgeVersion: true,
          },
        },
      },
    });

    const now = new Date();
    for (const device of devices) {
      const { bridge: zctrlPresence, zoneId, name } = device;
      if (!zctrlPresence || !zoneId || !name) continue;
      const zoneInstances = present.get(zoneId);
      // Per-controller isolation: one failed status write must not starve the rest of the fleet.
      try {
        if (zoneInstances?.has(name)) {
          await this.markSeen(device, zctrlPresence, now);
        } else {
          await this.handleAbsent(device, zctrlPresence, (zoneInstances?.size ?? 0) > 0, now);
        }
      } catch (error) {
        this.logger.error(
          `Zone controller presence reconcile failed for ${name} (${device.id}): ${getErrorMessage(error)}`,
        );
      }
    }
  }

  // Present zone controllers get lastSeenAt bumped every sweep, so DB freshness is sweep-granular
  // (60s) rather than the reconciler's write-on-change semantics.
  private async markSeen(device: ZctrlDeviceRow, zctrlPresence: ZctrlPresenceRow, now: Date): Promise<void> {
    if (!zctrlPresence.isOnline) {
      const downtime = zctrlPresence.lastOfflineAt
        ? Math.floor((now.getTime() - zctrlPresence.lastOfflineAt.getTime()) / 1000)
        : 0;
      this.logger.log(
        `Zone controller ${device.name} (zone ${formatZone(device.zoneId ?? '', device.zone?.name)}) back online ` +
          `(downtime: ${Math.floor(downtime / 60)}m)`,
      );
    }
    await this.prisma.bridge.update({
      where: { deviceId: device.id },
      data: { isOnline: true, lastSeenAt: now },
    });
  }

  private async handleAbsent(
    device: ZctrlDeviceRow,
    zctrlPresence: ZctrlPresenceRow,
    zoneOnline: boolean,
    now: Date,
  ): Promise<void> {
    const zone = formatZone(device.zoneId ?? '', device.zone?.name);

    if (zctrlPresence.isOnline) {
      this.logger.warn(`Zone controller ${device.name} (zone ${zone}) missing from presence — marking offline`);
      await this.prisma.bridge.update({
        where: { deviceId: device.id },
        data: { isOnline: false, lastOfflineAt: now },
      });
      return;
    }

    const offlineSince = zctrlPresence.lastOfflineAt ?? zctrlPresence.lastSeenAt;
    if (!offlineSince) return;
    if (now.getTime() - offlineSince.getTime() < ZCTRL_OFFLINE_ALERT_AFTER_MS) return;
    // Whole-zone outages are zone.alert's job — bridge.alert (the zone controller alert) only covers partial outages.
    if (!zoneOnline) return;
    // an operator took it out of service on purpose, so its absence is not an outage
    if (device.maintenance.length > 0) return;
    // Episode dedupe: a stamp at/after this episode's offline transition means already alerted.
    if (zctrlPresence.offlineAlertSentAt && zctrlPresence.offlineAlertSentAt >= offlineSince) return;

    await this.sendZctrlOfflineAlert(device, zctrlPresence, offlineSince);
  }

  private async sendZctrlOfflineAlert(
    device: ZctrlDeviceRow,
    zctrlPresence: ZctrlPresenceRow,
    offlineSince: Date,
  ): Promise<void> {
    const zone = formatZone(device.zoneId ?? '', device.zone?.name);

    try {
      await this.prisma.bridge.update({
        where: { deviceId: device.id },
        data: { offlineAlertSentAt: new Date() },
      });
    } catch (error) {
      this.logger.error(
        `Failed to stamp offlineAlertSentAt for zone controller ${device.name} (${device.id})`,
        getErrorMessage(error),
      );
    }

    if (this.hydraHostEnv !== 'prod') {
      this.logger.log(
        `Skipping zone controller offline alert in ${this.hydraHostEnv} environment for zone controller ${device.name} (zone ${zone})`,
      );
      return;
    }

    const lastSeenAt = zctrlPresence.lastSeenAt ?? offlineSince;
    this.logger.warn(`[EVENT] Zone controller offline: ${device.name} (zone ${zone})`);

    this.eventBus.emit('bridge.alert', {
      deviceId: device.id,
      instanceId: device.name ?? device.id,
      zoneId: device.zoneId ?? '',
      zoneName: device.zone?.name ?? device.zoneId ?? '',
      lastSeenAt,
      offlineSince,
      timeSinceLastSeenSeconds: Math.floor((Date.now() - lastSeenAt.getTime()) / 1000),
      bridgeVersion: zctrlPresence.bridgeVersion,
    });
  }
}
