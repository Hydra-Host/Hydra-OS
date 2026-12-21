import { HOST_PLUGIN_ID, PLUGIN_EVENT_BUS, type HydraOsEventMap, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { AgentRevokePayload } from '@repo/hub-zctrl-protocol';
import '@repo/lifecycle';
import { getErrorMessage } from 'src/common/error-utils';
import { DeviceContextService } from '../device-context.service';
import { AgentRevokeService } from './agent-revoke.service';

@Injectable()
export class AgentRevokeObserver implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AgentRevokeObserver.name);
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    private readonly deviceContext: DeviceContextService,
    private readonly agentRevoke: AgentRevokeService,
  ) {}

  onModuleInit(): void {
    const opts = { pluginId: HOST_PLUGIN_ID };
    this.unsubscribers.push(
      this.eventBus.on('deprovision.completed', (e) => this.revoke(e, 'deprovision_completed'), opts),
      this.eventBus.on('deprovision.failed', (e) => this.revoke(e, 'deprovision_failed'), opts),
    );
  }

  onModuleDestroy(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
  }

  private async revoke(
    event: HydraOsEventMap['deprovision.completed'] | HydraOsEventMap['deprovision.failed'],
    reason: AgentRevokePayload['reason'],
  ): Promise<void> {
    try {
      const zoneId = await this.deviceContext.getDeviceZoneId(event.deviceId);
      if (zoneId === null) {
        this.logger.warn(`No zone for device ${event.deviceId}: agent tokens not revoked (${reason})`);
        return;
      }
      await this.agentRevoke.revokeDevice({ zoneId, deviceId: event.deviceId, reason });
    } catch (error) {
      this.logger.error(
        `Failed to revoke agent tokens of device ${event.deviceId} (${reason}): ${getErrorMessage(error)}`,
      );
    }
  }
}
