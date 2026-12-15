import { Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Prisma } from '@repo/database';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { pruneInBatches } from 'src/common/prune-in-batches';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

export const RETENTION_DAYS = 90;
// Bounds hidden email-only dedupe rows (visible = false) and stale unread rows after one year.
export const HARD_RETENTION_DAYS = 365;
export const BATCH_SIZE = 5_000;
export const MAX_BATCHES = 20;

const DAY_MS = 24 * 60 * 60 * 1000;
const NOTIFICATION_TABLE = Prisma.sql`"Notification"`;

@Injectable()
export class NotificationRetentionCron {
  constructor(
    private readonly prisma: PrismaClient,
    @Logger(NotificationRetentionCron.name) private readonly logger: LoggerService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'notification-retention' })
  async pruneNotifications(): Promise<void> {
    const now = Date.now();
    const readCutoff = new Date(now - RETENTION_DAYS * DAY_MS);
    const hardCutoff = new Date(now - HARD_RETENTION_DAYS * DAY_MS);

    await this.runPass({
      label: 'read notifications',
      days: RETENTION_DAYS,
      predicate: Prisma.sql`visible = true AND "readAt" < ${readCutoff}`,
      countRemaining: () => this.prisma.notification.count({ where: { visible: true, readAt: { lt: readCutoff } } }),
    });

    await this.runPass({
      label: 'notifications',
      days: HARD_RETENTION_DAYS,
      predicate: Prisma.sql`"createdAt" < ${hardCutoff}`,
      countRemaining: () => this.prisma.notification.count({ where: { createdAt: { lt: hardCutoff } } }),
    });
  }

  private async runPass(options: {
    label: string;
    days: number;
    predicate: Prisma.Sql;
    countRemaining: () => Promise<number>;
  }): Promise<void> {
    try {
      const { deleted, remaining } = await pruneInBatches(this.prisma, {
        table: NOTIFICATION_TABLE,
        predicate: options.predicate,
        batchSize: BATCH_SIZE,
        maxBatches: MAX_BATCHES,
        countRemaining: options.countRemaining,
      });
      if (deleted > 0) {
        this.logger.log(`Purged ${deleted} ${options.label} older than ${options.days} days`);
      }
      if (remaining > 0) {
        this.logger.warn(
          `Notification retention hit its batch cap; ${remaining} ${options.label} remain older than ${options.days} days`,
        );
      }
    } catch (error) {
      this.logger.error(
        `Notification retention cleanup failed for ${options.label} older than ${options.days} days: ${getErrorMessage(error)}`,
      );
    }
  }
}
