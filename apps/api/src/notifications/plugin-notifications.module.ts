import { PLUGIN_NOTIFICATIONS } from '@hydrahost/plugin-sdk';
import { Global, Module } from '@nestjs/common';

import { HostPluginNotifications } from './host-plugin-notifications';
import { NotificationsModule } from './notifications.module';

@Global()
@Module({
  imports: [NotificationsModule],
  providers: [HostPluginNotifications, { provide: PLUGIN_NOTIFICATIONS, useExisting: HostPluginNotifications }],
  exports: [PLUGIN_NOTIFICATIONS],
})
export class PluginNotificationsModule {}
