// Verifies NotificationRetentionCron 90-day read prune and 365-day hard createdAt prune passes.
import { captureSql } from 'src/ipam/__test__/sql-capture';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import {
  BATCH_SIZE,
  HARD_RETENTION_DAYS,
  MAX_BATCHES,
  NotificationRetentionCron,
  RETENTION_DAYS,
} from '../notification-retention.cron';

const DAY_MS = 24 * 60 * 60 * 1000;

const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() };

const isSqlTemplate = (value: unknown): value is TemplateStringsArray =>
  Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, 'raw');

function capturedDelete(call: readonly unknown[]) {
  const first = call[0];
  if (!isSqlTemplate(first)) throw new Error('expected a sql template');
  const captured = captureSql(first, call.slice(1));
  return { sql: captured.sql.replace(/\s+/g, ' ').trim(), values: captured.values };
}

function build(options: { executeRaw: Mock; remaining?: number }) {
  const count = vi.fn().mockResolvedValue(options.remaining ?? 0);
  const prisma = { $executeRaw: options.executeRaw, notification: { count } };
  const cron = new NotificationRetentionCron(prisma as unknown as PrismaClient, logger as never);
  return { cron, count };
}

describe('NotificationRetentionCron', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers().setSystemTime(new Date('2026-11-27T08:00:00.000Z'));
  });

  afterEach(() => vi.useRealTimers());

  it('runs the 90-day visible read pass and the 365-day hard createdAt pass in LIMITed batches', async () => {
    const executeRaw = vi.fn().mockResolvedValue(0);
    const { cron } = build({ executeRaw });

    await cron.pruneNotifications();

    expect(executeRaw).toHaveBeenCalledTimes(2);
    const readPass = capturedDelete(executeRaw.mock.calls[0]);
    expect(readPass.sql).toBe(
      'DELETE FROM "Notification" WHERE id IN (SELECT id FROM "Notification" WHERE visible = true AND "readAt" < ? LIMIT ?)',
    );
    expect(RETENTION_DAYS).toBe(90);
    expect(readPass.values).toEqual([new Date(Date.now() - 90 * DAY_MS), BATCH_SIZE]);

    const hardPass = capturedDelete(executeRaw.mock.calls[1]);
    expect(hardPass.sql).toBe(
      'DELETE FROM "Notification" WHERE id IN (SELECT id FROM "Notification" WHERE "createdAt" < ? LIMIT ?)',
    );
    expect(HARD_RETENTION_DAYS).toBe(365);
    expect(hardPass.values).toEqual([new Date(Date.now() - 365 * DAY_MS), BATCH_SIZE]);
  });

  it('stops each pass after the first short batch without counting the backlog or logging', async () => {
    const executeRaw = vi.fn().mockResolvedValue(0);
    const { cron, count } = build({ executeRaw });

    await cron.pruneNotifications();

    expect(executeRaw).toHaveBeenCalledTimes(2);
    expect(count).not.toHaveBeenCalled();
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('batches each pass independently and logs deleted counts for both passes', async () => {
    const executeRaw = vi.fn().mockResolvedValueOnce(BATCH_SIZE).mockResolvedValueOnce(12).mockResolvedValueOnce(7);
    const { cron } = build({ executeRaw });

    await cron.pruneNotifications();

    expect(executeRaw).toHaveBeenCalledTimes(3);
    expect(logger.log).toHaveBeenCalledWith(`Purged ${BATCH_SIZE + 12} read notifications older than 90 days`);
    expect(logger.log).toHaveBeenCalledWith('Purged 7 notifications older than 365 days');
  });

  it('stops at the batch cap and warns with the backlog for each capped pass', async () => {
    const executeRaw = vi.fn().mockResolvedValue(BATCH_SIZE);
    const { cron, count } = build({ executeRaw, remaining: 42 });

    await cron.pruneNotifications();

    expect(executeRaw).toHaveBeenCalledTimes(MAX_BATCHES * 2);
    expect(count).toHaveBeenNthCalledWith(1, {
      where: { visible: true, readAt: { lt: new Date(Date.now() - RETENTION_DAYS * DAY_MS) } },
    });
    expect(count).toHaveBeenNthCalledWith(2, {
      where: { createdAt: { lt: new Date(Date.now() - HARD_RETENTION_DAYS * DAY_MS) } },
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('42 read notifications remain older than 90 days'),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('42 notifications remain older than 365 days'));
  });

  it('isolates errors so a failure in the read pass still runs the hard ceiling pass', async () => {
    const executeRaw = vi.fn().mockRejectedValueOnce(new Error('deadlock detected')).mockResolvedValueOnce(4);
    const { cron } = build({ executeRaw });

    await expect(cron.pruneNotifications()).resolves.toBeUndefined();

    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      'Notification retention cleanup failed for read notifications older than 90 days: deadlock detected',
    );
    expect(logger.log).toHaveBeenCalledWith('Purged 4 notifications older than 365 days');
  });
});
