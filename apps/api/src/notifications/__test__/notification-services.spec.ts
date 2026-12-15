// Verifies publisher delivery, inbox queries, thread folding, and preference reads across the split services.
import { getQueueToken } from '@nestjs/bullmq';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { NotificationSchema } from '@repo/api-client';
import { Prisma } from '@repo/database';
import { isRecord } from '@repo/utils';
import { AuthType } from 'src/auth/identity-context';
import { ContextService } from 'src/common/context/context.service';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { HostPluginNotifications } from '../host-plugin-notifications';
import {
  DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS,
  NOTIFICATION_EMAIL_QUEUE,
  SEND_NOTIFICATION_EMAIL_JOB,
} from '../notification-email.types';
import { NotificationInboxService } from '../notification-inbox.service';
import { NotificationPreferencesService } from '../notification-preferences.service';
import { NotificationPublisherService } from '../notification-publisher.service';

const USER_ID = 'user-1';
const OTHER_USER_ID = 'user-2';

function knownRequestError(code: string) {
  return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
    code,
    clientVersion: 'test',
  });
}

describe('notification services', () => {
  let service: {
    publish: NotificationPublisherService['publish'];
    clearHref: NotificationPublisherService['clearHref'];
    list: NotificationInboxService['list'];
    listThread: NotificationInboxService['listThread'];
    unreadCount: NotificationInboxService['unreadCount'];
    markRead: NotificationInboxService['markRead'];
    markAllRead: NotificationInboxService['markAllRead'];
    getPreferences: NotificationPreferencesService['getPreferences'];
    updatePreferences: NotificationPreferencesService['updatePreferences'];
  };
  let publisher: NotificationPublisherService;

  const mockPrisma = {
    notification: {
      create: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(),
      groupBy: vi.fn().mockResolvedValue([]),
      count: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    notificationPreference: {
      findMany: vi.fn().mockResolvedValue([]),
      findUnique: vi.fn(),
      upsert: vi.fn(),
    },
  };

  const mockContext = {
    identity: { authType: AuthType.Session },
    userId: USER_ID,
  };

  const mockPubSub = {
    publishNotificationPing: vi.fn().mockResolvedValue(undefined),
  };

  const mockEmailQueue = {
    add: vi.fn().mockResolvedValue({ id: 'job-1' }),
  };

  const flushPing = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(async () => {
    vi.clearAllMocks();
    mockContext.identity = { authType: AuthType.Session };
    mockContext.userId = USER_ID;
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 1 });
    mockPrisma.notification.groupBy.mockResolvedValue([]);
    mockPrisma.notificationPreference.findMany.mockResolvedValue([]);
    mockPubSub.publishNotificationPing.mockResolvedValue(undefined);
    mockEmailQueue.add.mockResolvedValue({ id: 'job-1' });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        NotificationPreferencesService,
        NotificationPublisherService,
        NotificationInboxService,
        { provide: PrismaClient, useValue: mockPrisma },
        { provide: ContextService, useValue: mockContext },
        { provide: RedisPubSubService, useValue: mockPubSub },
        { provide: getQueueToken(NOTIFICATION_EMAIL_QUEUE), useValue: mockEmailQueue },
      ],
    }).compile();

    publisher = module.get(NotificationPublisherService);
    const inbox = module.get(NotificationInboxService);
    const preferences = module.get(NotificationPreferencesService);
    service = {
      publish: (input) => publisher.publish(input),
      clearHref: (organizationId, href) => publisher.clearHref(organizationId, href),
      list: (query) => inbox.list(query),
      listThread: (id) => inbox.listThread(id),
      unreadCount: (query) => inbox.unreadCount(query),
      markRead: (id) => inbox.markRead(id),
      markAllRead: (query) => inbox.markAllRead(query),
      getPreferences: () => preferences.getPreferences(),
      updatePreferences: (input) => preferences.updatePreferences(input),
    };
  });

  it('persists severity and details on the in-app row and enqueues a notificationId BullMQ email job', async () => {
    mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });

    await service.publish({
      type: 'provision.approval.requested',
      idempotencyKey: 'provision-approval-requested:job-1',
      userIds: [USER_ID],
      organizationId: 'org-1',
      title: 'Title',
      body: 'Body',
      href: '/plugins/operator-hub/provision-approvals',
      alertSeverity: 'warning',
      details: [{ label: 'Server', value: 'host-1' }],
      channels: { inApp: true, email: true },
    });

    expect(mockPrisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: USER_ID,
        idempotencyKey: 'provision-approval-requested:job-1',
        type: 'provision.approval.requested',
        severity: 'warning',
        details: [{ label: 'Server', value: 'host-1' }],
        visible: true,
      }),
    });
    expect(mockEmailQueue.add).toHaveBeenCalledExactlyOnceWith(
      SEND_NOTIFICATION_EMAIL_JOB,
      { notificationId: 'n1' },
      DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS,
    );
  });

  it('delegates plugin publish calls through HostPluginNotifications', async () => {
    mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });
    const adapter = new HostPluginNotifications(publisher);

    await adapter.publish({
      type: 'plugin.notice',
      idempotencyKey: 'plugin-notice:1',
      userIds: [USER_ID],
      title: 'Plugin notice',
      body: 'Ready',
      channels: { inApp: true, email: false },
    });

    expect(mockPrisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        userId: USER_ID,
        type: 'plugin.notice',
        severity: null,
      }),
    });
  });

  it('drops the previous inbox row without re-stamping already-read heads when a newer event shares the thread', async () => {
    const createdAt = new Date('2026-11-27T16:00:00.000Z');
    mockPrisma.notification.create.mockResolvedValue({ id: 'n2', createdAt });

    await service.publish({
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      threadKey: 'provision:dep-1',
      userIds: [USER_ID],
      title: 'Provisioning complete',
      body: 'Done',
      channels: { inApp: true, email: true },
    });
    await flushPing();

    const olderHeads = {
      userId: USER_ID,
      threadKey: 'provision:dep-1',
      inboxHead: true,
      visible: true,
      OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: 'n2' } }],
    };
    expect(mockPrisma.notification.updateMany).toHaveBeenNthCalledWith(1, {
      where: { ...olderHeads, readAt: null },
      data: { inboxHead: false, readAt: expect.any(Date) },
    });
    expect(mockPrisma.notification.updateMany).toHaveBeenNthCalledWith(2, {
      where: { ...olderHeads, readAt: { not: null } },
      data: { inboxHead: false },
    });
    expect(mockPubSub.publishNotificationPing).toHaveBeenCalledExactlyOnceWith(USER_ID);
  });

  it('does not supersede anything when the publish has no thread key', async () => {
    mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });

    await service.publish({
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      userIds: [USER_ID],
      title: 'Provisioning complete',
      body: 'Done',
      channels: { inApp: true, email: false },
    });

    expect(mockPrisma.notification.updateMany).not.toHaveBeenCalled();
  });

  it('does not mark the first supplier org notification read when the same user is published for a second org', async () => {
    const rows: { id: string; threadKey: string; organizationId: string; readAt: Date | null }[] = [];
    mockPrisma.notification.create.mockImplementation((args: unknown) => {
      if (!isRecord(args) || !isRecord(args.data)) throw new Error('expected create data');
      const threadKey = args.data.threadKey;
      const organizationId = args.data.organizationId;
      if (typeof threadKey !== 'string' || typeof organizationId !== 'string') {
        throw new Error('expected thread key and organization');
      }
      const row: { id: string; threadKey: string; organizationId: string; readAt: Date | null } = {
        id: `n-${rows.length + 1}`,
        threadKey,
        organizationId,
        readAt: null,
      };
      rows.push(row);
      return Promise.resolve({ ...row, createdAt: new Date(1_700_000_000_000 + rows.length * 1000) });
    });
    mockPrisma.notification.updateMany.mockImplementation((args: unknown) => {
      if (!isRecord(args) || !isRecord(args.where) || !isRecord(args.data)) return Promise.resolve({ count: 0 });
      const threadKey = args.where.threadKey;
      const readAt = args.data.readAt;
      if (args.where.readAt === null && readAt instanceof Date && typeof threadKey === 'string') {
        const headId = rows.filter((row) => row.threadKey === threadKey).at(-1)?.id;
        for (const row of rows) {
          if (row.threadKey === threadKey && row.id !== headId && row.readAt === null) row.readAt = readAt;
        }
      }
      return Promise.resolve({ count: 0 });
    });

    await service.publish({
      type: 'zone.alert',
      idempotencyKey: 'zone-alert:zone-1:t:sup-a',
      userIds: [USER_ID],
      organizationId: 'sup-a',
      title: 'Zone offline',
      body: 'offline',
      alertSeverity: 'error',
      threadKey: 'zone:zone-1:sup-a',
      channels: { inApp: true, email: true },
    });
    await service.publish({
      type: 'zone.alert',
      idempotencyKey: 'zone-alert:zone-1:t:sup-b',
      userIds: [USER_ID],
      organizationId: 'sup-b',
      title: 'Zone offline',
      body: 'offline',
      alertSeverity: 'error',
      threadKey: 'zone:zone-1:sup-b',
      channels: { inApp: true, email: true },
    });

    expect(mockPrisma.notification.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ threadKey: 'zone:zone-1:sup-b', readAt: null }),
        data: expect.objectContaining({ readAt: expect.any(Date) }),
      }),
    );
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.organizationId === 'sup-a')?.readAt).toBeNull();
    expect(rows.find((row) => row.organizationId === 'sup-b')?.readAt).toBeNull();
  });

  describe('unread badge ping', () => {
    const inAppPublish = {
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      userIds: [USER_ID],
      title: 'Provisioning complete',
      body: 'Done',
      channels: { inApp: true, email: false },
    };

    it('pings the recipient after an in-app publish', async () => {
      mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });

      await service.publish(inAppPublish);
      await flushPing();

      expect(mockPubSub.publishNotificationPing).toHaveBeenCalledExactlyOnceWith(USER_ID);
    });

    it('attaches an alert payload to the ping only when alertSeverity is set on a newly created visible row', async () => {
      mockPrisma.notification.create.mockResolvedValue({ id: 'n-urgent', createdAt: new Date() });

      await service.publish({
        type: 'provision.failed',
        idempotencyKey: 'provision-failed:job-1',
        userIds: [USER_ID],
        organizationId: 'org-1',
        title: 'Provisioning failed',
        body: 'Timed out',
        href: '/deployments/dep-1',
        alertSeverity: 'error',
        channels: { inApp: true, email: false },
      });
      await flushPing();

      expect(mockPubSub.publishNotificationPing).toHaveBeenCalledExactlyOnceWith(USER_ID, {
        id: 'n-urgent',
        organizationId: 'org-1',
        type: 'provision.failed',
        title: 'Provisioning failed',
        body: 'Timed out',
        href: '/deployments/dep-1',
        severity: 'error',
      });
    });

    it('persists warning alertSeverity for plugin notifications and enqueues the email job', async () => {
      mockPrisma.notification.create.mockResolvedValue({ id: 'n-warn', createdAt: new Date() });

      await service.publish({
        type: 'plugin.quota.nearing',
        idempotencyKey: 'plugin-quota:org-1',
        userIds: [USER_ID],
        organizationId: 'org-1',
        title: 'Quota warning',
        body: '80% of quota used',
        alertSeverity: 'warning',
        channels: { inApp: true, email: true },
      });
      await flushPing();

      expect(mockPrisma.notification.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          severity: 'warning',
        }),
      });
      expect(mockPubSub.publishNotificationPing).toHaveBeenCalledExactlyOnceWith(USER_ID, {
        id: 'n-warn',
        organizationId: 'org-1',
        type: 'plugin.quota.nearing',
        title: 'Quota warning',
        body: '80% of quota used',
        href: null,
        severity: 'warning',
      });
      expect(mockEmailQueue.add).toHaveBeenCalledWith(
        SEND_NOTIFICATION_EMAIL_JOB,
        { notificationId: 'n-warn' },
        DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS,
      );
    });

    it('sends a bare ping without an alert when alertSeverity is omitted', async () => {
      mockPrisma.notification.create.mockResolvedValue({ id: 'n-routine', createdAt: new Date() });

      await service.publish({
        type: 'provision.failed',
        idempotencyKey: 'provision-failed:routine-1',
        userIds: [USER_ID],
        title: 'Routine event',
        body: 'No live toast requested',
        channels: { inApp: true, email: false },
      });
      await flushPing();

      expect(mockPubSub.publishNotificationPing).toHaveBeenCalledExactlyOnceWith(USER_ID);
    });

    it('degrades an unrecognized runtime alertSeverity to a bare inbox ping with null severity', async () => {
      mockPrisma.notification.create.mockResolvedValue({ id: 'n-info', createdAt: new Date() });
      const warn = vi.spyOn(publisher['logger'], 'warn').mockImplementation(() => undefined);

      await service.publish({
        ...inAppPublish,
        // @ts-expect-error untyped JS plugins can pass an unrecognized runtime severity
        alertSeverity: 'info',
      });
      await flushPing();

      expect(mockPrisma.notification.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ severity: null }),
      });
      expect(mockPubSub.publishNotificationPing).toHaveBeenCalledExactlyOnceWith(USER_ID);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('unrecognized alertSeverity "info"'));
    });

    it('does not ping on a duplicate publish', async () => {
      mockPrisma.notification.create.mockRejectedValue(knownRequestError('P2002'));

      await service.publish(inAppPublish);
      await flushPing();

      expect(mockPubSub.publishNotificationPing).not.toHaveBeenCalled();
    });

    it('does not ping when the recipient turned in-app off', async () => {
      mockPrisma.notificationPreference.findMany.mockResolvedValue([
        { userId: USER_ID, inApp: false, emailMode: 'all' },
      ]);
      mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });

      await service.publish({ ...inAppPublish, channels: { inApp: true, email: true } });
      await flushPing();

      expect(mockPrisma.notification.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ visible: false }),
      });
      expect(mockPubSub.publishNotificationPing).not.toHaveBeenCalled();
    });

    it('pings after marking an unread row read', async () => {
      mockPrisma.notification.findUnique.mockResolvedValue({ id: 'n1', userId: USER_ID, readAt: null, visible: true });
      mockPrisma.notification.update.mockResolvedValue({ id: 'n1', userId: USER_ID, readAt: new Date() });

      await service.markRead('n1');
      await flushPing();

      expect(mockPubSub.publishNotificationPing).toHaveBeenCalledExactlyOnceWith(USER_ID);
    });

    it('does not ping when the row was already read', async () => {
      mockPrisma.notification.findUnique.mockResolvedValue({
        id: 'n1',
        userId: USER_ID,
        readAt: new Date('2026-11-01T00:00:00.000Z'),
        visible: true,
      });

      await service.markRead('n1');
      await flushPing();

      expect(mockPubSub.publishNotificationPing).not.toHaveBeenCalled();
    });

    it('pings after mark-all-read changes rows', async () => {
      mockPrisma.notification.updateMany.mockResolvedValue({ count: 3 });

      await service.markAllRead({});
      await flushPing();

      expect(mockPubSub.publishNotificationPing).toHaveBeenCalledExactlyOnceWith(USER_ID);
    });

    it('does not ping when mark-all-read changes nothing', async () => {
      mockPrisma.notification.updateMany.mockResolvedValue({ count: 0 });

      await service.markAllRead({});
      await flushPing();

      expect(mockPubSub.publishNotificationPing).not.toHaveBeenCalled();
    });

    it('logs and swallows a failed ping', async () => {
      const warn = vi.spyOn(publisher['logger'], 'warn').mockImplementation(() => undefined);
      mockPubSub.publishNotificationPing.mockRejectedValue(new Error('redis down'));
      mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });

      await expect(service.publish(inAppPublish)).resolves.toBeUndefined();
      await flushPing();

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to publish notification ping'));
    });
  });

  it('skips enqueuing a second email when the idempotency key already exists and emailSentAt is set', async () => {
    mockPrisma.notification.create.mockRejectedValue(knownRequestError('P2002'));
    mockPrisma.notification.findUnique.mockResolvedValue({
      id: 'n1',
      emailSentAt: new Date('2026-11-25T12:00:00.000Z'),
    });

    await service.publish({
      type: 'provision.approval.requested',
      idempotencyKey: 'provision-approval-requested:job-1',
      userIds: [USER_ID],
      title: 'Title',
      body: 'Body',
      channels: { inApp: true, email: true },
    });

    expect(mockPrisma.notification.findUnique).toHaveBeenCalledWith({
      where: { userId_idempotencyKey: { userId: USER_ID, idempotencyKey: 'provision-approval-requested:job-1' } },
      select: { id: true, emailSentAt: true },
    });
    expect(mockEmailQueue.add).not.toHaveBeenCalled();
  });

  it('rejects email-only publish without inApp', async () => {
    await expect(
      service.publish({
        type: 'provision.approval.requested',
        idempotencyKey: 'provision-approval-requested:job-1',
        userIds: [USER_ID],
        title: 'Title',
        body: 'Body',
        channels: { inApp: false, email: true },
      }),
    ).rejects.toThrow('email channel requires inApp: true for idempotency');
    expect(mockPrisma.notification.create).not.toHaveBeenCalled();
    expect(mockEmailQueue.add).not.toHaveBeenCalled();
  });

  it('logs and swallows a notification email queue failure without failing publish', async () => {
    const warn = vi.spyOn(publisher['logger'], 'warn').mockImplementation(() => undefined);
    mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });
    mockEmailQueue.add.mockRejectedValueOnce(new Error('redis down'));

    await expect(
      service.publish({
        type: 'provision.approval.requested',
        idempotencyKey: 'provision-approval-requested:job-1',
        userIds: [USER_ID],
        title: 'Title',
        body: 'Body',
        channels: { inApp: true, email: true },
      }),
    ).resolves.toBeUndefined();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Failed to enqueue notification email n1: redis down'));
  });

  it('forbids API-key auth from listing notifications', async () => {
    mockContext.identity = { authType: AuthType.ApiKey };

    await expect(service.list({ page: 1 })).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockPrisma.notification.findMany).not.toHaveBeenCalled();
  });

  it('lists one newest-first page of inbox heads with normalized severity and details', async () => {
    mockPrisma.notification.findMany.mockResolvedValue([
      {
        id: 'n2',
        severity: 'error',
        details: [{ label: 'Server', value: 'srv-01', extra: 'ignored' }],
        threadKey: null,
      },
      {
        id: 'n1',
        severity: null,
        details: [],
        threadKey: null,
      },
    ]);
    mockPrisma.notification.count.mockResolvedValue(2);

    const result = await service.list({ page: 1 });

    expect(result).toEqual({
      data: [
        {
          id: 'n2',
          severity: 'error',
          details: [{ label: 'Server', value: 'srv-01' }],
          earlierCount: 0,
        },
        {
          id: 'n1',
          severity: null,
          details: null,
          earlierCount: 0,
        },
      ],
      meta: { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 },
    });
    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, visible: true, inboxHead: true },
      select: expect.any(Object),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: 0,
      take: 20,
    });
    expect(mockPrisma.notification.groupBy).not.toHaveBeenCalled();
    expect(mockPrisma.notification.count).toHaveBeenCalledWith({
      where: { userId: USER_ID, visible: true, inboxHead: true },
    });
  });

  it('filters list by read status and severity pills without clobbering organization OR scope', async () => {
    mockPrisma.notification.findMany.mockResolvedValue([]);
    mockPrisma.notification.count.mockResolvedValue(0);

    await service.list({ page: 1, unreadOnly: true });
    expect(mockPrisma.notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { userId: USER_ID, visible: true, inboxHead: true, readAt: null },
      }),
    );

    await service.list({ page: 1, filters: 'status:eq:read|severity:eq:error' });
    expect(mockPrisma.notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          userId: USER_ID,
          visible: true,
          inboxHead: true,
          readAt: { not: null },
          AND: [{ severity: 'error' }],
        },
      }),
    );

    await service.list({ page: 1, organizationId: 'org-1', filters: 'severity:neq:error' });
    expect(mockPrisma.notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          userId: USER_ID,
          visible: true,
          inboxHead: true,
          OR: [{ organizationId: 'org-1' }, { organizationId: null }],
          AND: [{ OR: [{ severity: { not: 'error' } }, { severity: null }] }],
        },
      }),
    );
  });

  it.each([
    {
      label: 'unreadOnly with only the read pill matches nothing',
      query: { page: 1, unreadOnly: true, filters: 'status:eq:read' },
      expectedWhere: { userId: USER_ID, visible: true, inboxHead: true, id: { in: [] } },
    },
    {
      label: 'unreadOnly with both status pills narrows to unread',
      query: { page: 1, unreadOnly: true, filters: 'status:eq:unread|status:eq:read' },
      expectedWhere: { userId: USER_ID, visible: true, inboxHead: true, readAt: null },
    },
    {
      label: 'both status pills without unreadOnly add no readAt filter',
      query: { page: 1, filters: 'status:eq:unread|status:eq:read' },
      expectedWhere: { userId: USER_ID, visible: true, inboxHead: true },
    },
    {
      label: 'status:neq:read narrows to unread rows',
      query: { page: 1, filters: 'status:neq:read' },
      expectedWhere: { userId: USER_ID, visible: true, inboxHead: true, readAt: null },
    },
  ])('applies readStateWhere edge case when $label', async ({ query, expectedWhere }) => {
    mockPrisma.notification.findMany.mockResolvedValue([]);
    mockPrisma.notification.count.mockResolvedValue(0);

    await service.list(query);

    expect(mockPrisma.notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: expectedWhere }),
    );
  });

  it('computes earlierCount via a single groupBy on threaded rows and strips internal threadKey', async () => {
    mockPrisma.notification.findMany.mockResolvedValue([
      { id: 'n2', threadKey: 'provision:dep-1' },
      { id: 'n1', threadKey: null },
    ]);
    mockPrisma.notification.count.mockResolvedValue(2);
    mockPrisma.notification.groupBy.mockResolvedValue([{ threadKey: 'provision:dep-1', _count: { _all: 3 } }]);

    const result = await service.list({ page: 1 });

    expect(mockPrisma.notification.groupBy).toHaveBeenCalledExactlyOnceWith({
      by: ['threadKey'],
      where: {
        userId: USER_ID,
        visible: true,
        inboxHead: false,
        threadKey: { in: ['provision:dep-1'] },
      },
      _count: { _all: true },
    });
    expect(result.data).toEqual([
      { id: 'n2', severity: null, details: null, earlierCount: 3 },
      { id: 'n1', severity: null, details: null, earlierCount: 0 },
    ]);
    expect(result.data[0]).not.toHaveProperty('threadKey');
  });

  it('lists earlier visible thread items newest-first and enforces ownership and visibility', async () => {
    mockPrisma.notification.findUnique.mockResolvedValueOnce({
      id: 'n-head',
      userId: USER_ID,
      visible: true,
      threadKey: 'provision:dep-1',
    });
    mockPrisma.notification.findMany.mockResolvedValueOnce([{ id: 'n-earlier', severity: null, details: null }]);

    const items = await service.listThread('n-head');

    expect(items).toEqual([{ id: 'n-earlier', severity: null, details: null }]);
    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith({
      where: {
        userId: USER_ID,
        threadKey: 'provision:dep-1',
        visible: true,
        inboxHead: false,
        id: { not: 'n-head' },
      },
      select: expect.any(Object),
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });

    mockPrisma.notification.findUnique.mockResolvedValueOnce({
      id: 'n-other',
      userId: OTHER_USER_ID,
      visible: true,
      threadKey: 'provision:dep-1',
    });
    await expect(service.listThread('n-other')).rejects.toBeInstanceOf(NotFoundException);

    mockPrisma.notification.findUnique.mockResolvedValueOnce({
      id: 'n-hidden',
      userId: USER_ID,
      visible: false,
      threadKey: 'provision:dep-1',
    });
    await expect(service.listThread('n-hidden')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('offsets later pages and reports how many pages remain', async () => {
    mockPrisma.notification.findMany.mockResolvedValue([{ id: 'n6' }]);
    mockPrisma.notification.count.mockResolvedValue(11);

    const result = await service.list({ page: 3, pageSize: 5 });

    expect(result.meta).toEqual({ page: 3, pageSize: 5, totalItems: 11, totalPages: 3 });
    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 10, take: 5 }));
  });

  it('keeps the unique id tie-breaker after caller sorts on createdAt, title, or type', async () => {
    mockPrisma.notification.findMany.mockResolvedValue([]);
    mockPrisma.notification.count.mockResolvedValue(0);

    await service.list({ page: 1, sort: 'createdAt:asc' });
    expect(mockPrisma.notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ orderBy: [{ createdAt: 'asc' }, { id: 'desc' }] }),
    );

    await service.list({ page: 1, sort: 'title:asc' });
    expect(mockPrisma.notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ orderBy: [{ title: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }] }),
    );

    await service.list({ page: 1, sort: 'type:asc' });
    expect(mockPrisma.notification.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ orderBy: [{ type: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }] }),
    );
  });

  it('searches title and body inside the session user scope', async () => {
    mockPrisma.notification.findMany.mockResolvedValue([]);
    mockPrisma.notification.count.mockResolvedValue(0);

    await service.list({ page: 1, search: 'provision' });

    const firstCall = mockPrisma.notification.findMany.mock.calls[0]?.[0];
    expect(firstCall?.where).toMatchObject({ userId: USER_ID, visible: true, inboxHead: true });
    expect(JSON.stringify(firstCall?.where?.AND)).toContain('"title"');
    expect(JSON.stringify(firstCall?.where?.AND)).toContain('"body"');
  });

  it('selects only NotificationSchema fields plus stripped threadKey, keeping visible and emailSentAt server-side', async () => {
    mockPrisma.notification.findMany.mockResolvedValue([]);
    mockPrisma.notification.count.mockResolvedValue(0);

    await service.list({ page: 1 });

    const firstArg: unknown = mockPrisma.notification.findMany.mock.calls[0]?.[0];
    const select = isRecord(firstArg) && isRecord(firstArg.select) ? firstArg.select : {};
    const expectedDbFields = Object.keys(NotificationSchema.shape).filter((key) => key !== 'earlierCount');
    expect(Object.keys(select).sort()).toEqual([...expectedDbFields, 'threadKey'].sort());
    expect(select).not.toHaveProperty('visible');
    expect(select).not.toHaveProperty('emailSentAt');
    expect(select).not.toHaveProperty('inboxHead');
  });

  it('lists org-scoped and unscoped rows when listing by organization', async () => {
    mockPrisma.notification.findMany.mockResolvedValue([{ id: 'n-unscoped', organizationId: null, threadKey: null }]);
    mockPrisma.notification.count.mockResolvedValue(1);

    const result = await service.list({ page: 1, organizationId: 'org-B' });

    expect(result.data).toEqual([
      { id: 'n-unscoped', organizationId: null, severity: null, details: null, earlierCount: 0 },
    ]);
    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: USER_ID,
          visible: true,
          inboxHead: true,
          OR: [{ organizationId: 'org-B' }, { organizationId: null }],
        },
      }),
    );
  });

  it('returns unread count for the session user', async () => {
    mockPrisma.notification.count.mockResolvedValue(3);

    const result = await service.unreadCount({});

    expect(result).toEqual({ count: 3 });
    expect(mockPrisma.notification.count).toHaveBeenCalledWith({
      where: { userId: USER_ID, visible: true, inboxHead: true, readAt: null },
    });
  });

  it('returns unread count with org-scoped OR filter', async () => {
    mockPrisma.notification.count.mockResolvedValue(2);

    await service.unreadCount({ organizationId: 'org-1' });

    expect(mockPrisma.notification.count).toHaveBeenCalledWith({
      where: {
        userId: USER_ID,
        visible: true,
        inboxHead: true,
        OR: [{ organizationId: 'org-1' }, { organizationId: null }],
        readAt: null,
      },
    });
  });

  it('forbids API-key auth from unread count', async () => {
    mockContext.identity = { authType: AuthType.ApiKey };

    await expect(service.unreadCount({})).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockPrisma.notification.count).not.toHaveBeenCalled();
  });

  it('marks all unread notifications read for the session user', async () => {
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 4 });

    const result = await service.markAllRead({});

    expect(result).toEqual({ count: 4 });
    expect(mockPrisma.notification.updateMany).toHaveBeenCalledWith({
      where: { userId: USER_ID, visible: true, inboxHead: true, readAt: null },
      data: { readAt: expect.any(Date) },
    });
  });

  it('marks all read with org-scoped OR filter', async () => {
    mockPrisma.notification.updateMany.mockResolvedValue({ count: 1 });

    await service.markAllRead({ organizationId: 'org-1' });

    expect(mockPrisma.notification.updateMany).toHaveBeenCalledWith({
      where: {
        userId: USER_ID,
        visible: true,
        inboxHead: true,
        OR: [{ organizationId: 'org-1' }, { organizationId: null }],
        readAt: null,
      },
      data: { readAt: expect.any(Date) },
    });
  });

  it('forbids API-key auth from marking all read', async () => {
    mockContext.identity = { authType: AuthType.ApiKey };

    await expect(service.markAllRead({})).rejects.toBeInstanceOf(ForbiddenException);
    expect(mockPrisma.notification.updateMany).not.toHaveBeenCalled();
  });

  it('returns 404 when marking another user notification read', async () => {
    mockPrisma.notification.findUnique.mockResolvedValue({
      id: 'n1',
      userId: OTHER_USER_ID,
      readAt: null,
      visible: true,
    });

    await expect(service.markRead('n1')).rejects.toBeInstanceOf(NotFoundException);
    expect(mockPrisma.notification.update).not.toHaveBeenCalled();
  });

  it('returns existing row when marking an already-read notification', async () => {
    const existing = {
      id: 'n1',
      userId: USER_ID,
      severity: null,
      details: null,
      readAt: new Date('2024-01-01T00:00:00.000Z'),
    };
    mockPrisma.notification.findUnique.mockResolvedValue({ ...existing, visible: true });

    const result = await service.markRead('n1');

    expect(result).toEqual(existing);
    expect(mockPrisma.notification.update).not.toHaveBeenCalled();
  });

  it('marks an unread notification as read', async () => {
    const existing = { id: 'n1', userId: USER_ID, severity: null, details: null, readAt: null };
    const updated = { ...existing, readAt: new Date('2024-06-01T00:00:00.000Z') };
    mockPrisma.notification.findUnique.mockResolvedValue({ ...existing, visible: true });
    mockPrisma.notification.update.mockResolvedValue(updated);

    const result = await service.markRead('n1');

    expect(result).toEqual(updated);
    expect(mockPrisma.notification.update).toHaveBeenCalledWith({
      where: { id: 'n1' },
      data: { readAt: expect.any(Date) },
      select: expect.objectContaining({ id: true, readAt: true }),
    });
    expect(mockPrisma.notification.findUnique).toHaveBeenCalledWith({
      where: { id: 'n1' },
      select: expect.objectContaining({ userId: true, visible: true }),
    });
  });

  it('returns 404 when marking a hidden notification read', async () => {
    mockPrisma.notification.findUnique.mockResolvedValue({
      id: 'n1',
      userId: USER_ID,
      visible: false,
      readAt: null,
    });

    await expect(service.markRead('n1')).rejects.toBeInstanceOf(NotFoundException);
    expect(mockPrisma.notification.update).not.toHaveBeenCalled();
  });

  it('skips a recipient who turned both channels off and still delivers the other', async () => {
    mockPrisma.notificationPreference.findMany.mockResolvedValue([{ userId: USER_ID, inApp: false, emailMode: 'off' }]);
    mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });

    await service.publish({
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      userIds: [USER_ID, OTHER_USER_ID],
      organizationId: 'org-1',
      title: 'Title',
      body: 'Body',
      href: '/deployments/dep-1',
      channels: { inApp: true, email: true },
    });

    expect(mockPrisma.notificationPreference.findMany).toHaveBeenCalledWith({
      where: { userId: { in: [USER_ID, OTHER_USER_ID] } },
      select: { userId: true, inApp: true, email: true, emailMode: true },
    });
    expect(mockPrisma.notification.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: OTHER_USER_ID, visible: true }),
    });
    expect(mockEmailQueue.add).toHaveBeenCalledExactlyOnceWith(
      SEND_NOTIFICATION_EMAIL_JOB,
      { notificationId: 'n1' },
      DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS,
    );
  });

  it('keeps the in-app row and skips email when emailMode is off', async () => {
    mockPrisma.notificationPreference.findMany.mockResolvedValue([{ userId: USER_ID, inApp: true, emailMode: 'off' }]);
    mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });

    await service.publish({
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      userIds: [USER_ID],
      title: 'Title',
      body: 'Body',
      channels: { inApp: true, email: true },
    });

    expect(mockPrisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: USER_ID, visible: true }),
    });
    expect(mockEmailQueue.add).not.toHaveBeenCalled();
  });

  it('delivers only error or warning emails when emailMode is urgent_only', async () => {
    mockPrisma.notificationPreference.findMany.mockResolvedValue([
      { userId: USER_ID, inApp: true, emailMode: 'urgent_only' },
      { userId: OTHER_USER_ID, inApp: false, emailMode: 'urgent_only' },
    ]);
    mockPrisma.notification.create
      .mockResolvedValueOnce({ id: 'n-routine', createdAt: new Date() })
      .mockResolvedValueOnce({ id: 'n-urgent-1', createdAt: new Date() })
      .mockResolvedValueOnce({ id: 'n-urgent-2', createdAt: new Date() });

    await service.publish({
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      userIds: [USER_ID, OTHER_USER_ID],
      title: 'Provisioning complete',
      body: 'Ready',
      channels: { inApp: true, email: true },
    });

    expect(mockPrisma.notification.create).toHaveBeenCalledTimes(1);
    expect(mockPrisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: USER_ID, visible: true }),
    });
    expect(mockEmailQueue.add).not.toHaveBeenCalled();

    await service.publish({
      type: 'provision.failed',
      idempotencyKey: 'provision-failed:job-1',
      userIds: [USER_ID, OTHER_USER_ID],
      title: 'Provisioning failed',
      body: 'Timed out',
      alertSeverity: 'error',
      channels: { inApp: true, email: true },
    });

    expect(mockPrisma.notification.create).toHaveBeenCalledTimes(3);
    expect(mockPrisma.notification.create).toHaveBeenNthCalledWith(3, {
      data: expect.objectContaining({ userId: OTHER_USER_ID, visible: false, severity: 'error' }),
    });
    expect(mockEmailQueue.add).toHaveBeenCalledTimes(2);
  });

  it('records a hidden row and enqueues email when in-app is off', async () => {
    mockPrisma.notificationPreference.findMany.mockResolvedValue([{ userId: USER_ID, inApp: false, emailMode: 'all' }]);
    mockPrisma.notification.create.mockResolvedValue({ id: 'n1', createdAt: new Date() });

    await service.publish({
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      userIds: [USER_ID],
      title: 'Title',
      body: 'Body',
      channels: { inApp: true, email: true },
    });

    expect(mockPrisma.notification.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ userId: USER_ID, visible: false }),
    });
    expect(mockEmailQueue.add).toHaveBeenCalledExactlyOnceWith(
      SEND_NOTIFICATION_EMAIL_JOB,
      { notificationId: 'n1' },
      DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS,
    );
  });

  it('does not enqueue email again when the hidden row already exists and emailSentAt is set', async () => {
    mockPrisma.notificationPreference.findMany.mockResolvedValue([{ userId: USER_ID, inApp: false, emailMode: 'all' }]);
    mockPrisma.notification.create.mockRejectedValue(knownRequestError('P2002'));
    mockPrisma.notification.findUnique.mockResolvedValue({
      id: 'n1',
      emailSentAt: new Date('2026-11-25T12:00:00.000Z'),
    });

    await service.publish({
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      userIds: [USER_ID],
      title: 'Title',
      body: 'Body',
      channels: { inApp: true, email: true },
    });

    expect(mockEmailQueue.add).not.toHaveBeenCalled();
  });

  it('re-enqueues email on a duplicate publish when emailSentAt is still null', async () => {
    mockPrisma.notificationPreference.findMany.mockResolvedValue([{ userId: USER_ID, inApp: false, emailMode: 'all' }]);
    mockPrisma.notification.create.mockRejectedValueOnce(knownRequestError('P2002'));
    mockPrisma.notification.findUnique.mockResolvedValueOnce({ id: 'n1', emailSentAt: null });

    await service.publish({
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      userIds: [USER_ID],
      title: 'Title',
      body: 'Body',
      channels: { inApp: true, email: true },
    });

    expect(mockEmailQueue.add).toHaveBeenCalledExactlyOnceWith(
      SEND_NOTIFICATION_EMAIL_JOB,
      { notificationId: 'n1' },
      DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS,
    );
  });

  it('does not look up the existing row on a duplicate when emailMode is off', async () => {
    mockPrisma.notificationPreference.findMany.mockResolvedValue([{ userId: USER_ID, inApp: true, emailMode: 'off' }]);
    mockPrisma.notification.create.mockRejectedValue(knownRequestError('P2002'));

    await service.publish({
      type: 'provision.completed',
      idempotencyKey: 'provision-completed:job-1',
      userIds: [USER_ID],
      title: 'Title',
      body: 'Body',
      channels: { inApp: true, email: true },
    });

    expect(mockPrisma.notification.findUnique).not.toHaveBeenCalled();
    expect(mockEmailQueue.add).not.toHaveBeenCalled();
  });

  it('returns default preferences when the user has no preference row', async () => {
    mockPrisma.notificationPreference.findUnique.mockResolvedValue(null);

    await expect(service.getPreferences()).resolves.toEqual({
      inApp: true,
      emailMode: 'all',
    });
  });

  it('returns the saved preference including emailMode and reconciles legacy email disagreements from older images', async () => {
    mockPrisma.notificationPreference.findUnique.mockResolvedValueOnce({
      inApp: true,
      email: true,
      emailMode: 'urgent_only',
    });

    await expect(service.getPreferences()).resolves.toEqual({
      inApp: true,
      emailMode: 'urgent_only',
    });

    mockPrisma.notificationPreference.findUnique.mockResolvedValueOnce({
      inApp: true,
      email: false,
      emailMode: 'urgent_only',
    });
    await expect(service.getPreferences()).resolves.toEqual({
      inApp: true,
      emailMode: 'off',
    });

    mockPrisma.notificationPreference.findUnique.mockResolvedValueOnce({
      inApp: false,
      email: true,
      emailMode: 'off',
    });
    await expect(service.getPreferences()).resolves.toEqual({
      inApp: false,
      emailMode: 'all',
    });
  });

  it('honors a legacy email=false opt-out written by an older image during publish', async () => {
    mockPrisma.notificationPreference.findMany.mockResolvedValue([
      { userId: USER_ID, inApp: true, email: false, emailMode: 'all' },
      { userId: OTHER_USER_ID, inApp: false, email: true, emailMode: 'off' },
    ]);
    mockPrisma.notification.create
      .mockResolvedValueOnce({ id: 'n-in-app', createdAt: new Date() })
      .mockResolvedValueOnce({ id: 'n-email', createdAt: new Date() });

    await service.publish({
      type: 'provision.failed',
      idempotencyKey: 'provision-failed:legacy-sync',
      userIds: [USER_ID, OTHER_USER_ID],
      title: 'Provisioning failed',
      body: 'Timed out',
      alertSeverity: 'error',
      channels: { inApp: true, email: true },
    });

    expect(mockEmailQueue.add).toHaveBeenCalledExactlyOnceWith(
      SEND_NOTIFICATION_EMAIL_JOB,
      { notificationId: 'n-email' },
      DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS,
    );
  });

  it('clears one organization href and pings the inbox heads that changed', async () => {
    mockPrisma.notification.findMany.mockResolvedValueOnce([
      { userId: USER_ID },
      { userId: USER_ID },
      { userId: OTHER_USER_ID },
    ]);

    await service.clearHref('org-1', '/deployments/dep-1');

    expect(mockPrisma.notification.findMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', href: '/deployments/dep-1', visible: true, inboxHead: true },
      select: { userId: true },
    });
    expect(mockPrisma.notification.updateMany).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', href: '/deployments/dep-1' },
      data: { href: null },
    });
    await flushPing();
    expect(mockPubSub.publishNotificationPing).toHaveBeenCalledTimes(2);
    expect(mockPubSub.publishNotificationPing).toHaveBeenCalledWith(USER_ID);
    expect(mockPubSub.publishNotificationPing).toHaveBeenCalledWith(OTHER_USER_ID);
  });

  it('upserts preferences and syncs legacy email boolean with emailMode !== off', async () => {
    mockPrisma.notificationPreference.upsert.mockResolvedValueOnce({
      inApp: true,
      emailMode: 'urgent_only',
    });

    await expect(service.updatePreferences({ inApp: true, emailMode: 'urgent_only' })).resolves.toEqual({
      inApp: true,
      emailMode: 'urgent_only',
    });
    expect(mockPrisma.notificationPreference.upsert).toHaveBeenCalledWith({
      where: { userId: USER_ID },
      create: { userId: USER_ID, inApp: true, email: true, emailMode: 'urgent_only' },
      update: { inApp: true, email: true, emailMode: 'urgent_only' },
      select: { inApp: true, emailMode: true },
    });

    mockPrisma.notificationPreference.upsert.mockResolvedValueOnce({
      inApp: false,
      emailMode: 'off',
    });

    await expect(service.updatePreferences({ inApp: false, emailMode: 'off' })).resolves.toEqual({
      inApp: false,
      emailMode: 'off',
    });
    expect(mockPrisma.notificationPreference.upsert).toHaveBeenLastCalledWith({
      where: { userId: USER_ID },
      create: { userId: USER_ID, inApp: false, email: false, emailMode: 'off' },
      update: { inApp: false, email: false, emailMode: 'off' },
      select: { inApp: true, emailMode: true },
    });
  });

  it('forbids API-key auth from reading or updating preferences', async () => {
    mockContext.identity = { authType: AuthType.ApiKey };

    await expect(service.getPreferences()).rejects.toBeInstanceOf(ForbiddenException);
    await expect(service.updatePreferences({ inApp: false, emailMode: 'all' })).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(mockPrisma.notificationPreference.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.notificationPreference.upsert).not.toHaveBeenCalled();
  });
});
