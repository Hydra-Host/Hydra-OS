import { type HydraOsEventMap, PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { getErrorMessage } from '@repo/utils';

import './netbird-zone-access-events.types';

import { TopologyReconcilerService } from './netbird-topology-reconciler.service';

const PLUGIN_ID = 'netbird-zone-access';

export interface ZoneReconciler {
  reconcileZone(zoneId: string): Promise<unknown>;
}

@Injectable()
export class NetbirdZoneAccessEventSubscribers implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(NetbirdZoneAccessEventSubscribers.name);
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    @Inject(PLUGIN_EVENT_BUS)
    private readonly eventBus: PluginEventBus,
    @Inject(TopologyReconcilerService)
    private readonly reconciler: ZoneReconciler,
  ) {}

  onModuleInit(): void {
    const opts = { pluginId: PLUGIN_ID };
    this.unsubscribers.push(
      this.eventBus.on('zone.created', (e) => this.reconcileBestEffort(e.id, 'reconcile zone'), opts),
      this.eventBus.on('zone.deactivated', (e) => this.reconcileBestEffort(e.id, 'tear down zone'), opts),
      this.eventBus.on(
        'zone.registration-approved',
        (e) => this.reconcileBestEffort(e.id, 'reconcile approved zone'),
        opts,
      ),
      this.eventBus.on('zctrl.maintenance.changed', (e) => this.handleZctrlMaintenanceChanged(e), opts),
    );
    this.logger.log('Subscribed to zone lifecycle events');
  }

  onModuleDestroy(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
  }

  private async reconcileBestEffort(zoneId: string, action: string): Promise<void> {
    try {
      await this.reconciler.reconcileZone(zoneId);
    } catch (error) {
      this.logger.error(`Failed to ${action} ${zoneId}: ${getErrorMessage(error)}`);
    }
  }

  private async handleZctrlMaintenanceChanged(event: HydraOsEventMap['zctrl.maintenance.changed']): Promise<void> {
    try {
      await this.reconciler.reconcileZone(event.zoneId);
    } catch (error) {
      this.logger.error(
        `Failed to reconcile zone ${event.zoneId} after a maintenance change: ${getErrorMessage(error)}`,
      );
    }
  }
}
