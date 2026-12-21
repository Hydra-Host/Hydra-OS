import { HOST_PLUGIN_ID, PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { SUSPENDED_ZONE_WHERE } from 'src/common/redis/suspended-zone-gate.service';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { z } from 'zod';
import { ZoneRedisAclService } from './zone-redis-acl.service';

const ZoneOrganizationRowsSchema = z.array(z.object({ suspendedAt: z.date().nullable() }));

@Injectable()
export class OrganizationSuspensionSubscriber implements OnModuleInit, OnModuleDestroy {
  private readonly unsubscribers: Array<() => void> = [];
  private running = false;

  constructor(
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    private readonly zoneRedisAcl: ZoneRedisAclService,
    private readonly prisma: PrismaClient,
    @Logger(OrganizationSuspensionSubscriber.name) private readonly logger: LoggerService,
  ) {}

  onModuleInit(): void {
    const opts = { pluginId: HOST_PLUGIN_ID };
    this.unsubscribers.push(
      this.eventBus.on('organization.suspended', (e) => this.convergeZones(e.zoneIds), opts),
      this.eventBus.on('organization.unsuspended', (e) => this.convergeZones(e.zoneIds), opts),
    );
  }

  onModuleDestroy(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
  }

  // reads the database, not the event: a suspend that a later unsuspend overtook must not delete the user
  async convergeZone(zoneId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const rows = ZoneOrganizationRowsSchema.parse(
        await tx.$queryRaw`SELECT o."suspendedAt" FROM "Zone" z JOIN "Organization" o ON o.id = z."organizationId" WHERE z.id = ${zoneId} AND z."deletedAt" IS NULL FOR SHARE OF o`,
      );
      const organization = rows[0];
      if (!organization) return;
      if (organization.suspendedAt) {
        await this.zoneRedisAcl.deleteUser(zoneId);
      } else {
        await this.zoneRedisAcl.restoreUserFromDb(zoneId);
      }
    });
  }

  @Cron(CronExpression.EVERY_5_MINUTES, { name: 'suspended-zone-redis-sweep' })
  async sweepSuspendedZones(): Promise<void> {
    if (!this.zoneRedisAcl.enabled) return;
    if (this.running) {
      this.logger.warn('Skipping the suspended zone Redis sweep because the previous run is still active');
      return;
    }

    this.running = true;
    try {
      const zones = await this.prisma.zone.findMany({
        where: SUSPENDED_ZONE_WHERE,
        select: { id: true },
      });
      await this.convergeZones(zones.map((zone) => zone.id));
    } catch (error) {
      this.logger.error(`The suspended zone Redis sweep query failed: ${getErrorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async convergeZones(zoneIds: readonly string[]): Promise<void> {
    if (!this.zoneRedisAcl.enabled) return;
    for (const zoneId of zoneIds) {
      try {
        await this.convergeZone(zoneId);
      } catch (error) {
        this.logger.error(`Failed to converge the Redis ACL user of zone ${zoneId}: ${getErrorMessage(error)}`);
      }
    }
  }
}
