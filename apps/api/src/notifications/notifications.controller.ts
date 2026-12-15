import { Controller } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';

import { NotificationInboxService } from './notification-inbox.service';
import { NotificationPreferencesService } from './notification-preferences.service';

@Controller()
export class NotificationsController {
  constructor(
    private readonly inbox: NotificationInboxService,
    private readonly preferences: NotificationPreferencesService,
  ) {}

  @TsRestHandler(contract.listNotifications)
  listNotifications() {
    return tsRestHandler(contract.listNotifications, async ({ query }) => {
      const body = await this.inbox.list(query);
      return { status: 200 as const, body };
    });
  }

  @TsRestHandler(contract.listNotificationThread)
  listNotificationThread() {
    return tsRestHandler(contract.listNotificationThread, async ({ params }) => {
      const body = await this.inbox.listThread(params.id);
      return { status: 200 as const, body };
    });
  }

  @TsRestHandler(contract.getNotificationUnreadCount)
  getNotificationUnreadCount() {
    return tsRestHandler(contract.getNotificationUnreadCount, async ({ query }) => {
      const body = await this.inbox.unreadCount(query);
      return { status: 200 as const, body };
    });
  }

  @TsRestHandler(contract.markNotificationRead)
  markNotificationRead() {
    return tsRestHandler(contract.markNotificationRead, async ({ params }) => {
      const body = await this.inbox.markRead(params.id);
      return { status: 200 as const, body };
    });
  }

  @TsRestHandler(contract.markAllNotificationsRead)
  markAllNotificationsRead() {
    return tsRestHandler(contract.markAllNotificationsRead, async ({ query }) => {
      const body = await this.inbox.markAllRead(query);
      return { status: 200 as const, body };
    });
  }

  @TsRestHandler(contract.getNotificationPreferences)
  getNotificationPreferences() {
    return tsRestHandler(contract.getNotificationPreferences, async () => {
      const body = await this.preferences.getPreferences();
      return { status: 200 as const, body };
    });
  }

  @TsRestHandler(contract.updateNotificationPreferences)
  updateNotificationPreferences() {
    return tsRestHandler(contract.updateNotificationPreferences, async ({ body }) => {
      const updated = await this.preferences.updatePreferences(body);
      return { status: 200 as const, body: updated };
    });
  }
}
