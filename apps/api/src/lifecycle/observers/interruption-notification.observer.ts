import { HOST_PLUGIN_ID, PLUGIN_EVENT_BUS, type HydraOsEventMap, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import '@repo/lifecycle';
import { BRAND_NAME } from 'src/common/branding';
import { getErrorMessage } from 'src/common/error-utils';
import { DeploymentRecord } from 'src/deployments/deployment.record';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { OrganizationMembershipsService } from 'src/organizations/members/organization-members.service';
import { formatMilliseconds } from 'src/utils/time-conversions';

@Injectable()
export class InterruptionNotificationObserver implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InterruptionNotificationObserver.name);
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    @Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus,
    private readonly notifications: NotificationPublisherService,
    private readonly memberships: OrganizationMembershipsService,
  ) {}

  onModuleInit(): void {
    const opts = { pluginId: HOST_PLUGIN_ID };
    this.unsubscribers.push(
      this.eventBus.on('deployment.interruption.scheduled', (e) => this.handleScheduled(e), opts),
      this.eventBus.on('deployment.interruption.completed', (e) => this.handleCompleted(e), opts),
      this.eventBus.on('deployment.interruption.queued', (e) => this.handleQueued(e), opts),
    );
  }

  onModuleDestroy(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
  }

  private async handleScheduled(event: HydraOsEventMap['deployment.interruption.scheduled']): Promise<void> {
    try {
      if (!event.organizationId) return;

      const aggregate = await DeploymentRecord.findAggregateUnscoped({ where: { id: event.deploymentId } });
      if (!aggregate) return;

      const userIds = await this.memberIds(event.organizationId);
      if (userIds.length === 0) return;

      const delayInMs = Math.max(0, event.interruptAt.getTime() - Date.now());
      const delayLabel = formatMilliseconds(delayInMs) || 'a short time';

      await this.notifications.publish({
        type: 'deployment.interruption.scheduled',
        idempotencyKey: `interruption-scheduled:${event.deploymentId}:${event.interruptAt.toISOString()}`,
        userIds,
        organizationId: event.organizationId,
        title: 'Deployment interruption notice',
        body: `A deployment will be deleted from your ${BRAND_NAME} account in approximately ${delayLabel}. Deployment: ${aggregate.nickname}.`,
        href: `/deployments/${event.deploymentId}`,
        alertSeverity: 'warning',
        threadKey: `interruption:${event.deploymentId}`,
        channels: { inApp: true, email: true },
      });
    } catch (error) {
      this.logger.warn(`Failed to publish deployment.interruption.scheduled notification: ${getErrorMessage(error)}`);
    }
  }

  // Completed and buyer-queued notices omit alertSeverity so only pre-eviction warnings page urgent_only/toast channels.
  // Completion uses the same org membership as the warning so the thread head moves for every member who saw it.
  private async handleCompleted(event: HydraOsEventMap['deployment.interruption.completed']): Promise<void> {
    try {
      const aggregate = await DeploymentRecord.findAggregateUnscoped({ where: { id: event.deploymentId } });
      if (!aggregate) return;

      const organizationId = event.organizationId ?? aggregate.customerId;
      if (!organizationId) return;

      const userIds = await this.memberIds(organizationId);
      if (userIds.length === 0) return;

      await this.notifications.publish({
        type: 'deployment.interruption.completed',
        idempotencyKey: `interruption-completed:${event.deploymentId}`,
        userIds,
        organizationId,
        title: 'Deployment interruption complete',
        body: `Your deployment has been interrupted. Deployment: ${aggregate.nickname}.`,
        threadKey: `interruption:${event.deploymentId}`,
        channels: { inApp: true, email: true },
      });
    } catch (error) {
      this.logger.warn(`Failed to publish deployment.interruption.completed notification: ${getErrorMessage(error)}`);
    }
  }

  private async handleQueued(event: HydraOsEventMap['deployment.interruption.queued']): Promise<void> {
    try {
      const userIds = await this.memberIds(event.incomingOrgId);
      if (userIds.length === 0) return;

      const delayLabel = formatMilliseconds(event.delayMs) || 'a short time';

      await this.notifications.publish({
        type: 'deployment.interruption.queued',
        idempotencyKey: `interruption-queued:${event.incomingJobId}`,
        userIds,
        organizationId: event.incomingOrgId,
        title: 'Interruption request queued',
        body: `Your interruption request has been issued. Provisioning of ${event.deploymentName} (device ${event.deviceId}) will begin in approximately ${delayLabel}.`,
        href: '/deployments',
        threadKey: `interruption:${event.incomingOrgId}:${event.deviceId}`,
        channels: { inApp: true, email: true },
      });
    } catch (error) {
      this.logger.warn(`Failed to publish deployment.interruption.queued notification: ${getErrorMessage(error)}`);
    }
  }

  private async memberIds(organizationId: string): Promise<string[]> {
    const members = await this.memberships.getMembersForAnOrganization(organizationId);
    return [...new Set(members.map((m) => m.user.id))];
  }
}
