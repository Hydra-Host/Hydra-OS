import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { EVENT_LOG_RETENTION_FLOOR_DAYS, Prisma } from '@repo/database';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { pruneInBatches } from 'src/common/prune-in-batches';
import { LoggerService } from 'src/logger/logger.service';
import { PrismaClient } from 'src/prisma/prisma.client';

export const DEFAULT_RETENTION_DAYS = EVENT_LOG_RETENTION_FLOOR_DAYS;
export const BATCH_SIZE = 10_000;
export const MAX_BATCHES_PER_TABLE = 100;

/** The database refuses a delete younger than its own floor, so the sweep stays this far above it to absorb clock skew. */
export const RETENTION_CLOCK_MARGIN_MS = 60 * 60 * 1000;

const POSITIVE_INTEGER = /^[1-9]\d*$/;

function configuredRetentionDays(configService: ConfigService): number {
  const configured = configService.get<string>('EVENT_LOG_RETENTION_DAYS') ?? '';
  // Strict pattern, not parseInt: parseInt('1.5') is 1, so a typo would purge a year of history.
  return POSITIVE_INTEGER.test(configured) ? parseInt(configured, 10) : DEFAULT_RETENTION_DAYS;
}

/** True when the configured value is below the floor the database enforces, so the floor applies instead. */
function isRetentionRaisedToFloor(configService: ConfigService): boolean {
  return configuredRetentionDays(configService) < EVENT_LOG_RETENTION_FLOOR_DAYS;
}

/** Shared with the export route: a cursor expires no later than this cron deletes the rows it points at. */
export function resolveRetentionDays(configService: ConfigService): number {
  return Math.max(configuredRetentionDays(configService), EVENT_LOG_RETENTION_FLOOR_DAYS);
}

const EVENT_LOG_TABLE = Prisma.sql`"EventLog"`;
const ACCESS_BUCKET_TABLE = Prisma.sql`"EventLogAccessBucket"`;

/** Each table gets its own BATCH_SIZE * MAX_BATCHES_PER_TABLE budget per tick, so the guarantee is
 *  monotonic progress — a backlog drains over successive nights, steady state holds the window. */
@Injectable()
export class EventLogRetentionCron {
  private readonly retentionDays: number;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly configService: ConfigService,
    @Logger(EventLogRetentionCron.name) private readonly logger: LoggerService,
  ) {
    this.retentionDays = resolveRetentionDays(this.configService);
    if (isRetentionRaisedToFloor(this.configService)) {
      this.logger.warn(
        `EVENT_LOG_RETENTION_DAYS is below ${EVENT_LOG_RETENTION_FLOOR_DAYS}; event log rows are kept ${EVENT_LOG_RETENTION_FLOOR_DAYS} days`,
      );
    }
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM, { name: 'event-log-retention' })
  async pruneExpiredEvents(): Promise<void> {
    const cutoff = new Date(Date.now() - this.retentionDays * 24 * 60 * 60 * 1000 - RETENTION_CLOCK_MARGIN_MS);

    try {
      const events = await this.pruneOlderThan(EVENT_LOG_TABLE, cutoff, () =>
        this.prisma.eventLog.count({ where: { createdAt: { lt: cutoff } } }),
      );
      const buckets = await this.pruneOlderThan(ACCESS_BUCKET_TABLE, cutoff, () =>
        this.prisma.eventLogAccessBucket.count({ where: { createdAt: { lt: cutoff } } }),
      );

      if (events.deleted + buckets.deleted > 0) {
        this.logger.log(
          `Purged ${events.deleted} event log rows + ${buckets.deleted} access buckets older than ${this.retentionDays} days`,
        );
      }
      if (events.remaining + buckets.remaining > 0) {
        this.logger.warn(
          `Event log retention hit its per-table batch cap; ${events.remaining} event log rows + ${buckets.remaining} access buckets remain older than ${this.retentionDays} days`,
        );
      }
    } catch (error) {
      this.logger.error(`Event log retention cleanup failed: ${getErrorMessage(error)}`);
    }
  }

  private pruneOlderThan(table: Prisma.Sql, cutoff: Date, countRemaining: () => Promise<number>) {
    return pruneInBatches(this.prisma, {
      table,
      predicate: Prisma.sql`"createdAt" < ${cutoff}`,
      batchSize: BATCH_SIZE,
      maxBatches: MAX_BATCHES_PER_TABLE,
      countRemaining,
    });
  }
}
