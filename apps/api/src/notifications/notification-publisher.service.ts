import type { PluginNotificationPublishInput } from '@hydrahost/plugin-sdk';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NotificationAlertSeveritySchema,
  type NotificationAlertSeverity,
  type NotificationPingAlert,
} from '@repo/api-client';
import { Prisma } from '@repo/database';
import { Queue } from 'bullmq';
import { getErrorMessage } from 'src/common/error-utils';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { PrismaClient } from 'src/prisma/prisma.client';

import {
  DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS,
  NOTIFICATION_EMAIL_QUEUE,
  SEND_NOTIFICATION_EMAIL_JOB,
  type NotificationEmailJobInput,
} from './notification-email.types';
import { NotificationPreferencesService } from './notification-preferences.service';
import { allowsEmail } from './notification-row';

@Injectable()
export class NotificationPublisherService {
  private readonly logger = new Logger(NotificationPublisherService.name);

  constructor(
    private readonly prisma: PrismaClient,
    private readonly preferences: NotificationPreferencesService,
    private readonly redisPubSub: RedisPubSubService,
    @InjectQueue(NOTIFICATION_EMAIL_QUEUE) private readonly emailQueue: Queue,
  ) {}

  async publish(input: PluginNotificationPublishInput): Promise<void> {
    const userIds = [...new Set(input.userIds.filter(Boolean))];
    if (userIds.length === 0) return;
    if (!input.channels.inApp && !input.channels.email) return;
    if (!input.channels.inApp && input.channels.email) {
      throw new Error('email channel requires inApp: true for idempotency');
    }

    const parsedSeverity =
      input.alertSeverity !== undefined ? NotificationAlertSeveritySchema.safeParse(input.alertSeverity) : undefined;
    const alertSeverity = parsedSeverity?.success ? parsedSeverity.data : undefined;
    if (parsedSeverity && !parsedSeverity.success) {
      this.logger.warn(
        `Ignoring unrecognized alertSeverity ${JSON.stringify(input.alertSeverity)} on ${input.type}; delivering without a live alert`,
      );
    }
    const savedPreferences = await this.preferences.preferencesFor(userIds);

    for (const userId of userIds) {
      const saved = savedPreferences.get(userId) ?? DEFAULT_NOTIFICATION_PREFERENCES;
      const deliverInApp = input.channels.inApp && saved.inApp;
      const deliverEmail = input.channels.email && allowsEmail(saved.emailMode, alertSeverity);
      if (!deliverInApp && !deliverEmail) continue;

      const created = await this.tryCreate(userId, input, deliverInApp, alertSeverity);
      const createdId = created?.id ?? null;
      if (created && deliverInApp && input.threadKey) {
        await this.supersedeThread(userId, input.threadKey, created);
      }
      if (createdId && deliverInApp) {
        const alert: NotificationPingAlert | undefined = alertSeverity
          ? {
              id: createdId,
              organizationId: input.organizationId ?? null,
              type: input.type,
              title: input.title,
              body: input.body,
              href: input.href ?? null,
              severity: alertSeverity,
            }
          : undefined;
        this.ping(userId, alert);
      }
      if (!deliverEmail) continue;
      // A duplicate publish re-enqueues the email only while the previous send has not succeeded.
      const pendingId = createdId ?? (await this.unsentEmailNotificationId(userId, input.idempotencyKey));
      if (pendingId) {
        await this.enqueueEmailBestEffort({ notificationId: pendingId });
      }
    }
  }

  async clearHref(organizationId: string, href: string): Promise<void> {
    // href has no index; organizationId keeps this on Notification_organizationId_idx.
    const heads = await this.prisma.notification.findMany({
      where: { organizationId, href, visible: true, inboxHead: true },
      select: { userId: true },
    });
    await this.prisma.notification.updateMany({
      where: { organizationId, href },
      data: { href: null },
    });
    for (const userId of new Set(heads.map((row) => row.userId))) {
      this.ping(userId);
    }
  }

  ping(userId: string, alert?: NotificationPingAlert): void {
    const call = alert
      ? this.redisPubSub.publishNotificationPing(userId, alert)
      : this.redisPubSub.publishNotificationPing(userId);
    void call.catch((error: unknown) => {
      this.logger.warn(`Failed to publish notification ping: ${getErrorMessage(error)}`);
    });
  }

  /** Returns the new row's id and createdAt, or null when (userId, idempotencyKey) already exists. */
  private async tryCreate(
    userId: string,
    input: PluginNotificationPublishInput,
    visible: boolean,
    alertSeverity: NotificationAlertSeverity | undefined,
  ): Promise<{ id: string; createdAt: Date } | null> {
    const details = input.details?.length ? input.details.map(({ label, value }) => ({ label, value })) : undefined;
    try {
      const row = await this.prisma.notification.create({
        data: {
          userId,
          organizationId: input.organizationId,
          type: input.type,
          idempotencyKey: input.idempotencyKey,
          title: input.title,
          body: input.body,
          href: input.href,
          severity: alertSeverity ?? null,
          ...(details ? { details } : {}),
          visible,
          inboxHead: visible,
          ...(input.threadKey ? { threadKey: input.threadKey } : {}),
        },
      });
      return { id: row.id, createdAt: row.createdAt };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        this.logger.debug(`Skipped duplicate notification ${input.idempotencyKey} for user ${userId}`);
        return null;
      }
      throw error;
    }
  }

  // Older rows in the thread leave the inbox so the badge matches the one row the bell shows. Only rows strictly older
  // than the new head (in list order) are demoted, so concurrent publishes on one thread cannot demote each other.
  private async supersedeThread(
    userId: string,
    threadKey: string,
    head: { id: string; createdAt: Date },
  ): Promise<void> {
    const where = {
      userId,
      threadKey,
      inboxHead: true,
      visible: true,
      OR: [{ createdAt: { lt: head.createdAt } }, { createdAt: head.createdAt, id: { lt: head.id } }],
    };
    await this.prisma.notification.updateMany({
      where: { ...where, readAt: null },
      data: { inboxHead: false, readAt: new Date() },
    });
    await this.prisma.notification.updateMany({
      where: { ...where, readAt: { not: null } },
      data: { inboxHead: false },
    });
  }

  private async unsentEmailNotificationId(userId: string, idempotencyKey: string): Promise<string | null> {
    const existing = await this.prisma.notification.findUnique({
      where: { userId_idempotencyKey: { userId, idempotencyKey } },
      select: { id: true, emailSentAt: true },
    });
    return existing && existing.emailSentAt === null ? existing.id : null;
  }

  private async enqueueEmailBestEffort(job: NotificationEmailJobInput): Promise<void> {
    try {
      await this.emailQueue.add(SEND_NOTIFICATION_EMAIL_JOB, job, DEFAULT_NOTIFICATION_EMAIL_JOB_OPTIONS);
    } catch (error) {
      this.logger.warn(`Failed to enqueue notification email ${job.notificationId}: ${getErrorMessage(error)}`);
    }
  }
}
