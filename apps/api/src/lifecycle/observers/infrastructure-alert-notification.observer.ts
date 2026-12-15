import {
  HOST_PLUGIN_ID,
  PLUGIN_EVENT_BUS,
  type HydraOsEventMap,
  type PluginEventBus,
  type PluginNotificationPublishInput,
} from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { findZoneSupplierRecipients, type ZoneSupplierAudience } from '@repo/utils';
import { getErrorMessage } from 'src/common/error-utils';
import 'src/events/hydraos-events.types';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { PrismaClient } from 'src/prisma/prisma.client';

@Injectable()
export class InfrastructureAlertNotificationObserver implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InfrastructureAlertNotificationObserver.name);
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    private readonly notifications: NotificationPublisherService,
    private readonly prisma: PrismaClient,
  ) {}

  onModuleInit(): void {
    const opts = { pluginId: HOST_PLUGIN_ID };
    this.unsubscribers.push(
      this.eventBus.on('device.failed', (e) => this.handleDeviceFailed(e), opts),
      this.eventBus.on('zone.alert', (e) => this.handleZoneAlert(e), opts),
      this.eventBus.on('bridge.alert', (e) => this.handleZctrlAlert(e), opts),
      this.eventBus.on('deployment.fabric_failed', (e) => this.handleFabricFailed(e), opts),
    );
  }

  onModuleDestroy(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
  }

  private async handleDeviceFailed(event: HydraOsEventMap['device.failed']): Promise<void> {
    try {
      const deployment = event.deployment;
      if (!deployment) return;

      const user = await this.prisma.user.findUnique({
        where: { email: deployment.deployer.email },
        select: { id: true },
      });
      if (!user) {
        this.logger.warn(`Skipping device.failed notification: no user for deployer email on device ${event.deviceId}`);
        return;
      }

      const occurrence = event.lifecycleJobId ?? event.occurredAt.toISOString();
      await this.notifications.publish({
        type: 'device.failed',
        idempotencyKey: `device-failed:${event.deviceId}:${deployment.id}:${occurrence}`,
        userIds: [user.id],
        organizationId: deployment.customerOrganizationId,
        title: 'Device failed',
        body: `Device ${event.deviceName} reported a failure while deployed.`,
        href: `/deployments/${deployment.id}`,
        details: [
          { label: 'Device', value: event.deviceName },
          ...(event.primaryIp ? [{ label: 'Primary IP', value: event.primaryIp }] : []),
          { label: 'Deployment', value: deployment.id },
          ...(deployment.operatingSystemName ? [{ label: 'OS', value: deployment.operatingSystemName }] : []),
          ...(event.errorSummary ? [{ label: 'Error', value: event.errorSummary }] : []),
        ],
        alertSeverity: 'error',
        threadKey: `device:${event.deviceId}`,
        channels: { inApp: true, email: true },
      });
    } catch (error) {
      this.logger.warn(`Failed to publish device.failed notification: ${getErrorMessage(error)}`);
    }
  }

  private async handleZoneAlert(event: HydraOsEventMap['zone.alert']): Promise<void> {
    try {
      const recipients = await this.recipientsForZone(event.zoneId);
      if (recipients.length === 0) return;

      const lastHeartbeat = `${event.lastHeartbeatAt.toISOString()} (${event.timeSinceHeartbeatSeconds}s ago)`;
      const occurredAt = event.lastHeartbeatAt.toISOString();
      await this.publishPerSupplier(recipients, (audience) => ({
        type: 'zone.alert',
        idempotencyKey: `zone-alert:${event.zoneId}:${occurredAt}:${audience.organizationId}`,
        userIds: audience.userIds,
        organizationId: audience.organizationId,
        title: 'Zone offline',
        body: `Zone ${event.zoneName} is offline. Last heartbeat ${lastHeartbeat}. ${event.deviceCount} devices, ${event.activeRentalsCount} active rentals.`,
        href: `/dcim/zones/${event.zoneId}`,
        details: [
          { label: 'Zone', value: event.zoneName },
          { label: 'Last heartbeat', value: lastHeartbeat },
          { label: 'Devices', value: String(event.deviceCount) },
          { label: 'Active rentals', value: String(event.activeRentalsCount) },
        ],
        alertSeverity: 'error',
        threadKey: `zone:${event.zoneId}:${audience.organizationId}`,
        channels: { inApp: true, email: true },
      }));
    } catch (error) {
      this.logger.warn(`Failed to publish zone.alert notification: ${getErrorMessage(error)}`);
    }
  }

  private async handleZctrlAlert(event: HydraOsEventMap['bridge.alert']): Promise<void> {
    try {
      if (!event.zoneId) {
        this.logger.warn(`Skipping bridge.alert notification: missing zoneId for device ${event.deviceId}`);
        return;
      }

      const recipients = await this.recipientsForZone(event.zoneId);
      if (recipients.length === 0) return;

      const lastSeen = `${event.lastSeenAt.toISOString()} (${event.timeSinceLastSeenSeconds}s ago)`;
      const occurredAt = event.lastSeenAt.toISOString();
      await this.publishPerSupplier(recipients, (audience) => ({
        type: 'bridge.alert',
        idempotencyKey: `bridge-alert:${event.deviceId}:${occurredAt}:${audience.organizationId}`,
        userIds: audience.userIds,
        organizationId: audience.organizationId,
        title: 'Zone controller offline',
        body: `Zone controller ${event.instanceId} in zone ${event.zoneName} is offline. Last seen ${lastSeen}.`,
        href: `/dcim/zones/${event.zoneId}`,
        details: [
          { label: 'Zone controller', value: event.instanceId },
          { label: 'Zone', value: event.zoneName },
          { label: 'Last seen', value: lastSeen },
          ...(event.bridgeVersion ? [{ label: 'Version', value: event.bridgeVersion }] : []),
        ],
        alertSeverity: 'error',
        threadKey: `bridge:${event.deviceId}:${audience.organizationId}`,
        channels: { inApp: true, email: true },
      }));
    } catch (error) {
      this.logger.warn(`Failed to publish bridge.alert notification: ${getErrorMessage(error)}`);
    }
  }

  private async handleFabricFailed(event: HydraOsEventMap['deployment.fabric_failed']): Promise<void> {
    try {
      const recipients = await this.recipientsForZone(event.zoneId);
      if (recipients.length === 0) return;

      const verb = event.operation === 'apply' ? 'join' : 'leave';
      const host = event.deviceId ?? 'unknown';
      const partition = event.pkey ?? 'unknown';
      await this.publishPerSupplier(recipients, (audience) => ({
        type: 'deployment.fabric_failed',
        idempotencyKey: `fabric-failed:${event.deploymentId}:${event.planId}:${audience.organizationId}`,
        userIds: audience.userIds,
        organizationId: audience.organizationId,
        title: 'InfiniBand partition update failed',
        body: `Host ${host} could not ${verb} InfiniBand partition ${partition} for deployment ${event.deploymentId} (${event.errorCode}): ${event.message}`,
        href: `/dcim/zones/${event.zoneId}`,
        details: [
          { label: 'Host', value: host },
          { label: 'Partition', value: partition },
          { label: 'Deployment', value: event.deploymentId },
          { label: 'Error code', value: event.errorCode },
        ],
        alertSeverity: 'error',
        threadKey: `fabric:${event.deploymentId}:${audience.organizationId}`,
        channels: { inApp: true, email: true },
      }));
    } catch (error) {
      this.logger.warn(`Failed to publish deployment.fabric_failed notification: ${getErrorMessage(error)}`);
    }
  }

  private recipientsForZone(zoneId: string) {
    return findZoneSupplierRecipients(
      zoneId,
      (args) => this.prisma.device.findMany(args),
      (args) => this.prisma.member.findMany(args),
    );
  }

  private async publishPerSupplier(
    audiences: ZoneSupplierAudience[],
    inputFor: (audience: ZoneSupplierAudience) => PluginNotificationPublishInput,
  ): Promise<void> {
    const failures: unknown[] = [];
    for (const audience of audiences) {
      try {
        await this.notifications.publish(inputFor(audience));
      } catch (error) {
        failures.push(error);
        this.logger.warn(`Failed to publish to supplier org ${audience.organizationId}: ${getErrorMessage(error)}`);
      }
    }
    // One org's failure must not drop the rest; a total failure still reaches the handler catch.
    const failure = failures.at(-1);
    if (audiences.length > 0 && failures.length === audiences.length && failure !== undefined) {
      throw failure;
    }
  }
}
