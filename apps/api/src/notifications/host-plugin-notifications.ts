import type { PluginNotificationPublishInput, PluginNotifications } from '@hydrahost/plugin-sdk';
import { Injectable } from '@nestjs/common';

import { NotificationPublisherService } from './notification-publisher.service';

@Injectable()
export class HostPluginNotifications implements PluginNotifications {
  constructor(private readonly notifications: NotificationPublisherService) {}

  publish(input: PluginNotificationPublishInput): Promise<void> {
    return this.notifications.publish(input);
  }
}
