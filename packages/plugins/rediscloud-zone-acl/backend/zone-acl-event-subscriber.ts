import {
  type HydraOsEventMap,
  PLUGIN_EVENT_BUS,
  PLUGIN_PRISMA_CLIENT,
  type PluginEventBus,
} from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { PrismaClient } from '@repo/database';
import { getErrorMessage } from '@repo/utils';

import './hydraos-events.types';

import { type ExistingZoneAcl, ZoneAclProvisionerService } from './zone-acl-provisioner.service';

const PLUGIN_ID = 'rediscloud-zone-acl';

@Injectable()
export class ZoneAclEventSubscriber implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ZoneAclEventSubscriber.name);
  private readonly unsub: Array<() => void> = [];

  constructor(
    @Inject(ZoneAclProvisionerService) private readonly provisioner: ZoneAclProvisionerService,
    @Inject(PLUGIN_EVENT_BUS) private readonly bus: PluginEventBus,
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PrismaClient,
  ) {}

  onModuleInit(): void {
    const opts = { pluginId: PLUGIN_ID };
    this.unsub.push(this.bus.on('zone.registration-approved', (p) => this.onRegistrationApproved(p), opts));
    this.unsub.push(this.bus.on('zone.deactivated', (p) => this.onDeactivated(p), opts));
    this.unsub.push(this.bus.on('organization.suspended', (p) => this.onOrganizationSuspended(p), opts));
    this.unsub.push(this.bus.on('organization.unsuspended', (p) => this.onOrganizationUnsuspended(p), opts));
  }

  onModuleDestroy(): void {
    for (const off of this.unsub) off();
    this.unsub.length = 0;
  }

  private async onRegistrationApproved(payload: HydraOsEventMap['zone.registration-approved']): Promise<void> {
    try {
      // Provisions the ACL only: `zone.registration-approved` carries no actor to attribute a zone-secret write
      // to (same gap as the cron in zone-acl-run.service.ts) — a manual provision run writes it.
      const existingAcls = await this.provisioner.listExistingZoneAcls();
      await this.provisioner.provisionZone(payload.id, existingAcls.get(payload.id));
    } catch (error) {
      this.logger.error(`zone.registration-approved handler failed for zone ${payload.id}: ${getErrorMessage(error)}`);
    }
  }

  private onDeactivated(payload: HydraOsEventMap['zone.deactivated']): Promise<void> {
    return this.deactivateBestEffort(payload.id, 'zone.deactivated');
  }

  // reads the database, not the event: a suspend that a later unsuspend overtook must not tear the ACL down
  private async onOrganizationSuspended(payload: HydraOsEventMap['organization.suspended']): Promise<void> {
    for (const zoneId of payload.zoneIds) {
      try {
        const zone = await this.readZoneState(zoneId);
        if (zone && !zone.suspended) continue;
      } catch (error) {
        this.logger.error(`organization.suspended handler failed for zone ${zoneId}: ${getErrorMessage(error)}`);
        continue;
      }
      await this.deactivateBestEffort(zoneId, 'organization.suspended');
    }
  }

  private async onOrganizationUnsuspended(payload: HydraOsEventMap['organization.unsuspended']): Promise<void> {
    let existingAcls: Map<string, ExistingZoneAcl>;
    try {
      existingAcls = await this.provisioner.listExistingZoneAcls();
    } catch (error) {
      this.logger.error(`organization.unsuspended handler failed to list the ACLs: ${getErrorMessage(error)}`);
      return;
    }
    for (const zoneId of payload.zoneIds) {
      try {
        const zone = await this.readZoneState(zoneId);
        if (!zone || zone.deleted || zone.suspended) continue;
        await this.provisioner.provisionZone(zoneId, existingAcls.get(zoneId));
      } catch (error) {
        this.logger.error(`organization.unsuspended handler failed for zone ${zoneId}: ${getErrorMessage(error)}`);
      }
    }
  }

  private async deactivateBestEffort(zoneId: string, event: string): Promise<void> {
    try {
      await this.provisioner.deactivateZone(zoneId);
    } catch (error) {
      this.logger.error(`${event} handler failed for zone ${zoneId}: ${getErrorMessage(error)}`);
    }
  }

  private async readZoneState(zoneId: string): Promise<{ deleted: boolean; suspended: boolean } | null> {
    const zone = await this.db.zone.findUnique({
      where: { id: zoneId },
      select: { deletedAt: true, organization: { select: { suspendedAt: true } } },
    });
    if (!zone) return null;
    return { deleted: zone.deletedAt !== null, suspended: zone.organization.suspendedAt !== null };
  }
}
