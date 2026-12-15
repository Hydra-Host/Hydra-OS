import { Injectable } from '@nestjs/common';
import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences } from '@repo/api-client';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';

import {
  PREFERENCE_READ_SELECT,
  PREFERENCE_WRITE_SELECT,
  requireSessionUserId,
  resolveEmailMode,
} from './notification-row';

@Injectable()
export class NotificationPreferencesService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly contextService: ContextService,
  ) {}

  async getPreferences(): Promise<NotificationPreferences> {
    const userId = requireSessionUserId(this.contextService);
    const row = await this.prisma.notificationPreference.findUnique({
      where: { userId },
      select: PREFERENCE_READ_SELECT,
    });
    return row ? { inApp: row.inApp, emailMode: resolveEmailMode(row) } : { ...DEFAULT_NOTIFICATION_PREFERENCES };
  }

  async updatePreferences(input: NotificationPreferences): Promise<NotificationPreferences> {
    const userId = requireSessionUserId(this.contextService);
    const email = input.emailMode !== 'off';
    return this.prisma.notificationPreference.upsert({
      where: { userId },
      create: { userId, inApp: input.inApp, email, emailMode: input.emailMode },
      update: { inApp: input.inApp, email, emailMode: input.emailMode },
      select: PREFERENCE_WRITE_SELECT,
    });
  }

  async preferencesFor(userIds: string[]) {
    const rows = await this.prisma.notificationPreference.findMany({
      where: { userId: { in: userIds } },
      select: { userId: true, ...PREFERENCE_READ_SELECT },
    });
    return new Map(rows.map((row) => [row.userId, { inApp: row.inApp, emailMode: resolveEmailMode(row) }]));
  }
}
