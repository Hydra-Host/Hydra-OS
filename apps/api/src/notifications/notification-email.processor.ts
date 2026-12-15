import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { UserKind } from '@repo/database';
import { getBullMqTelemetry } from '@repo/telemetry';
import type { Job } from 'bullmq';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { EmailService } from 'src/email/email.service';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

import { parseStoredNotificationDetails } from './notification-details';
import {
  NOTIFICATION_EMAIL_QUEUE,
  NotificationEmailJobSchema,
  SEND_NOTIFICATION_EMAIL_JOB,
} from './notification-email.types';

@Injectable()
@Processor(NOTIFICATION_EMAIL_QUEUE, { telemetry: getBullMqTelemetry('brokkr-hub') })
export class NotificationEmailProcessor extends WorkerHost {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly email: EmailService,
    @Logger(NotificationEmailProcessor.name) private readonly logger: LoggerService,
  ) {
    super();
  }

  async process(job: Pick<Job<unknown, unknown, string>, 'name' | 'data'>): Promise<void> {
    if (job.name !== SEND_NOTIFICATION_EMAIL_JOB) {
      this.logger.warn(`[notification-email] Unknown job name "${job.name}" — skipping.`);
      return;
    }

    const { notificationId } = NotificationEmailJobSchema.parse(job.data);
    // Atomic claim ensures concurrent jobs for the same notification send at most one email; a failed send releases it.
    const claimedAt = new Date();
    const claim = await this.prisma.notification.updateMany({
      where: { id: notificationId, emailSentAt: null },
      data: { emailSentAt: claimedAt },
    });
    if (claim.count !== 1) return;

    try {
      const notification = await this.prisma.notification.findUnique({
        where: { id: notificationId },
        select: {
          userId: true,
          organizationId: true,
          title: true,
          body: true,
          href: true,
          severity: true,
          details: true,
        },
      });
      if (!notification) return;

      const user = await this.prisma.user.findUnique({
        where: { id: notification.userId },
        select: { email: true, kind: true },
      });
      if (!user?.email || user.kind !== UserKind.Human) return;

      const organizationName = await this.organizationNameFor(notification.organizationId ?? undefined);
      const details = parseStoredNotificationDetails(notification.details);

      await this.email.send.inAppNotification({
        email: user.email,
        title: notification.title,
        body: notification.body,
        ...(notification.severity ? { alertSeverity: notification.severity } : {}),
        ...(organizationName ? { organizationName } : {}),
        ...(details ? { details } : {}),
        ...(notification.href ? { href: notification.href } : {}),
      });
    } catch (error) {
      this.logger.warn(`Failed to send notification email ${notificationId}: ${getErrorMessage(error)}`);
      await this.releaseEmailClaim(notificationId, claimedAt);
      throw error;
    }
  }

  private async organizationNameFor(organizationId: string | undefined): Promise<string | undefined> {
    if (!organizationId) return undefined;
    const organization = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      select: { name: true, deletedAt: true },
    });
    return organization && !organization.deletedAt ? organization.name : undefined;
  }

  private async releaseEmailClaim(notificationId: string, claimedAt: Date): Promise<void> {
    try {
      await this.prisma.notification.updateMany({
        where: { id: notificationId, emailSentAt: claimedAt },
        data: { emailSentAt: null },
      });
    } catch (error) {
      this.logger.error(
        `Failed to release notification email claim ${notificationId}; it stays claimed and will not be retried: ${getErrorMessage(error)}`,
      );
    }
  }
}
