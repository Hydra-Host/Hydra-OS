import { PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { DeviceRole } from '@repo/database';
import { ZCTRL_MAINTENANCE_KEY, ZctrlMaintenanceAtomSchema } from '@repo/hub-zctrl-protocol';
import Redis from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { atomsMatch, ConfigAtomWriter, REDIS_CLIENT, scanKeys } from 'src/common/redis';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

const SCAN_COUNT = 100;
const KEY_SUFFIX = `:${ZCTRL_MAINTENANCE_KEY}`;

// The windows are written by more than one app, so the database is the only source and this cron the only publisher.
@Injectable()
export class ZctrlMaintenanceReconcilerService {
  private running = false;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly atomWriter: ConfigAtomWriter,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    @Logger(ZctrlMaintenanceReconcilerService.name) private readonly logger: LoggerService,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'zctrl-maintenance-reconciler' })
  async handleCron(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.reconcile();
    } catch (error) {
      this.logger.error(`Zone controller maintenance reconcile failed: ${getErrorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }

  async reconcile(): Promise<void> {
    const desired = await this.desiredByZone();
    const keys = await scanKeys(this.redis, `*${KEY_SUFFIX}`, SCAN_COUNT);
    const publishedZones = keys.map((key) => key.slice(0, -KEY_SUFFIX.length));

    for (const zoneId of new Set([...desired.keys(), ...publishedZones])) {
      try {
        await this.reconcileZone(zoneId, desired.get(zoneId) ?? []);
      } catch (error) {
        this.logger.error(`Zone controller maintenance publish failed for zone ${zoneId}: ${getErrorMessage(error)}`);
      }
    }
  }

  private async desiredByZone(): Promise<Map<string, string[]>> {
    const devices = await this.prisma.device.findMany({
      where: {
        role: DeviceRole.Bridge,
        deletedAt: null,
        zoneId: { not: null },
        name: { not: null },
        maintenance: { some: { disabledAt: null } },
      },
      select: { name: true, zoneId: true },
      orderBy: { name: 'asc' },
    });
    const byZone = new Map<string, string[]>();
    for (const { name, zoneId } of devices) {
      if (!name || !zoneId) continue;
      byZone.set(zoneId, [...(byZone.get(zoneId) ?? []), name]);
    }
    return byZone;
  }

  private async reconcileZone(zoneId: string, instanceIds: string[]): Promise<void> {
    // an unreadable atom counts as divergent and is rewritten
    const published = await this.atomWriter
      .readAtom(zoneId, ZCTRL_MAINTENANCE_KEY, ZctrlMaintenanceAtomSchema)
      .catch(() => null);
    if (instanceIds.length === 0) {
      await this.atomWriter.delKey(zoneId, ZCTRL_MAINTENANCE_KEY);
      this.logger.log(`Zone ${zoneId}: no zone controller in maintenance, atom cleared`);
      this.eventBus.emit('zctrl.maintenance.changed', { zoneId });
      return;
    }
    if (atomsMatch({ instanceIds }, published)) return;
    const result = await this.atomWriter.writeAtomJson(
      zoneId,
      ZCTRL_MAINTENANCE_KEY,
      { instanceIds },
      ZctrlMaintenanceAtomSchema,
      0,
      { request_id: null },
    );
    if (!result.written) {
      this.logger.warn(`Zone ${zoneId}: zone controllers in maintenance not published (${result.reason})`);
      return;
    }
    this.logger.log(`Zone ${zoneId}: zone controllers in maintenance published [${instanceIds.join(', ')}]`);
    this.eventBus.emit('zctrl.maintenance.changed', { zoneId });
  }
}
