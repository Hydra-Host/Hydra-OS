import { Injectable, NotFoundException } from '@nestjs/common';
import type {
  ListNotificationsQuery,
  MarkAllNotificationsReadQuery,
  MarkAllNotificationsReadResponse,
  Notification,
  NotificationThreadList,
  NotificationUnreadCount,
  NotificationUnreadCountQuery,
} from '@repo/api-client';
import { Prisma } from '@repo/database';
import { paginateQuery, type PaginatedResult } from '@repo/database/pagination';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';

import { NotificationPublisherService } from './notification-publisher.service';
import {
  NOTIFICATION_SELECT,
  requireSessionUserId,
  toNotification,
  type SelectedNotificationRow,
} from './notification-row';
import { NOTIFICATION_STATUS_PILL, notificationsPaginationConfig } from './notifications.pagination';

@Injectable()
export class NotificationInboxService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly contextService: ContextService,
    private readonly publisher: NotificationPublisherService,
  ) {}

  async list(query: ListNotificationsQuery): Promise<PaginatedResult<Notification>> {
    const userId = requireSessionUserId(this.contextService);
    const { organizationId, unreadOnly, ...pagination } = query;
    const rawPage = await paginateQuery<SelectedNotificationRow & { threadKey?: string | null }>(
      this.prisma.notification,
      pagination,
      notificationsPaginationConfig,
      {
        where: {
          ...this.scopedWhere(userId, organizationId),
          ...this.readStateWhere(unreadOnly, pagination.filters),
        },
        select: { ...NOTIFICATION_SELECT, threadKey: true },
      },
    );

    const threadKeys = [
      ...new Set(rawPage.data.map((row) => row.threadKey).filter((key): key is string => Boolean(key))),
    ];
    const countsByThread = new Map<string, number>();
    if (threadKeys.length > 0) {
      const grouped = await this.prisma.notification.groupBy({
        by: ['threadKey'],
        where: {
          ...this.earlierThreadRowsWhere(userId),
          threadKey: { in: threadKeys },
        },
        _count: { _all: true },
      });
      for (const entry of grouped) {
        if (entry.threadKey) countsByThread.set(entry.threadKey, entry._count._all);
      }
    }

    return {
      data: rawPage.data.map(({ threadKey, ...row }) => ({
        ...toNotification(row),
        earlierCount: threadKey ? (countsByThread.get(threadKey) ?? 0) : 0,
      })),
      meta: rawPage.meta,
    };
  }

  async listThread(id: string): Promise<NotificationThreadList> {
    const userId = requireSessionUserId(this.contextService);
    const head = this.requireOwnVisible(
      await this.prisma.notification.findUnique({
        where: { id },
        select: { id: true, userId: true, visible: true, threadKey: true },
      }),
      userId,
    );
    if (!head.threadKey) return [];
    const rows = await this.prisma.notification.findMany({
      where: {
        ...this.earlierThreadRowsWhere(userId),
        threadKey: head.threadKey,
        id: { not: head.id },
      },
      select: NOTIFICATION_SELECT,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    return rows.map(toNotification);
  }

  async unreadCount(query: NotificationUnreadCountQuery): Promise<NotificationUnreadCount> {
    const userId = requireSessionUserId(this.contextService);
    const count = await this.prisma.notification.count({
      where: {
        ...this.scopedWhere(userId, query.organizationId),
        readAt: null,
      },
    });
    return { count };
  }

  async markRead(id: string): Promise<Notification> {
    const userId = requireSessionUserId(this.contextService);
    const found = this.requireOwnVisible(
      await this.prisma.notification.findUnique({
        where: { id },
        select: { ...NOTIFICATION_SELECT, visible: true },
      }),
      userId,
    );
    const { visible: _visible, ...existing } = found;
    if (existing.readAt) return toNotification(existing);
    const updated = await this.prisma.notification.update({
      where: { id },
      data: { readAt: new Date() },
      select: NOTIFICATION_SELECT,
    });
    this.publisher.ping(userId);
    return toNotification(updated);
  }

  async markAllRead(query: MarkAllNotificationsReadQuery): Promise<MarkAllNotificationsReadResponse> {
    const userId = requireSessionUserId(this.contextService);
    const result = await this.prisma.notification.updateMany({
      where: {
        ...this.scopedWhere(userId, query.organizationId),
        readAt: null,
      },
      data: { readAt: new Date() },
    });
    if (result.count > 0) this.publisher.ping(userId);
    return { count: result.count };
  }

  private scopedWhere(userId: string, organizationId: string | undefined) {
    if (!organizationId) {
      return { userId, visible: true, inboxHead: true };
    }
    return {
      userId,
      visible: true,
      inboxHead: true,
      OR: [{ organizationId }, { organizationId: null }],
    };
  }

  private readStateWhere(unreadOnly: boolean | undefined, filters: string | undefined): Prisma.NotificationWhereInput {
    const statuses = NOTIFICATION_STATUS_PILL.values(filters);
    const allowed = statuses ? (unreadOnly ? statuses.filter((s) => s === 'unread') : statuses) : undefined;
    if (!allowed) {
      return unreadOnly ? { readAt: null } : {};
    }
    if (allowed.length === 0) return { id: { in: [] } };
    if (allowed.length === 1) {
      return allowed[0] === 'unread' ? { readAt: null } : { readAt: { not: null } };
    }
    return {};
  }

  // Missing, hidden and other users' rows share one 404 so the routes never reveal which it was.
  private requireOwnVisible<T extends { userId: string; visible: boolean }>(row: T | null, userId: string): T {
    if (!row || row.userId !== userId || !row.visible) {
      throw new NotFoundException('Notification not found');
    }
    return row;
  }

  // Shared so list()'s earlierCount disclosure and listThread() stay in lockstep.
  private earlierThreadRowsWhere(userId: string) {
    return { userId, visible: true, inboxHead: false };
  }
}
