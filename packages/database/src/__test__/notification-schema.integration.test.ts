// Verifies Notification schema columns, enums, shipped emailMode backfill SQL, retention index catalog state, and query plans.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, Prisma, type PrismaClient } from '../index.js';
import { rolledBack } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const EMAIL_MODE_MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261201120000_notification_email_mode_and_metadata/migration.sql', import.meta.url),
  'utf8',
);

function extractBackfillUpdateSql(sql: string): string {
  const match = sql.match(/^UPDATE\s+"NotificationPreference"\s+[^;]*;/m);
  if (!match) {
    throw new Error('Expected NotificationPreference backfill UPDATE statement in migration.sql');
  }
  return match[0];
}

describe.skipIf(!connectionString)('Notification schema and retention indexes', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    if (!connectionString) throw new Error('DATABASE_URL is required');
    prisma = createPrismaClient({ connectionString });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('persists Notification.severity, Notification.details, and NotificationPreference.emailMode', async () => {
    await rolledBack(prisma, async (tx) => {
      const user = await tx.user.create({
        data: { id: 'notif-meta-user-1', email: 'notif-meta-1@example.test' },
      });

      const pref = await tx.notificationPreference.create({
        data: { userId: user.id, inApp: true, email: true, emailMode: 'urgent_only' },
      });
      expect(pref.emailMode).toBe('urgent_only');

      const notif = await tx.notification.create({
        data: {
          userId: user.id,
          type: 'device.failed',
          idempotencyKey: 'device-failed:1',
          title: 'Device failed',
          body: 'BMC unreachable',
          severity: 'error',
          details: [{ label: 'Server', value: 'srv-01' }],
        },
      });
      expect(notif.severity).toBe('error');
      expect(notif.details).toEqual([{ label: 'Server', value: 'srv-01' }]);
    });
  });

  it('backfills legacy disabled-email preference rows to emailMode off idempotently without touching enabled rows', async () => {
    const backfillSql = extractBackfillUpdateSql(EMAIL_MODE_MIGRATION_SQL);

    await rolledBack(prisma, async (tx) => {
      const [optedOutUser, enabledUser, urgentOnlyUser] = await Promise.all([
        tx.user.create({ data: { id: 'notif-backfill-off', email: 'notif-backfill-off@example.test' } }),
        tx.user.create({ data: { id: 'notif-backfill-all', email: 'notif-backfill-all@example.test' } }),
        tx.user.create({ data: { id: 'notif-backfill-urgent', email: 'notif-backfill-urgent@example.test' } }),
      ]);

      await tx.notificationPreference.createMany({
        data: [
          { userId: optedOutUser.id, inApp: true, email: false, emailMode: 'all' },
          { userId: enabledUser.id, inApp: true, email: true, emailMode: 'all' },
          { userId: urgentOnlyUser.id, inApp: false, email: true, emailMode: 'urgent_only' },
        ],
      });

      const firstRun = await tx.$executeRawUnsafe(backfillSql);
      expect(firstRun).toBe(1);

      const rows = await tx.notificationPreference.findMany({
        where: { userId: { in: [optedOutUser.id, enabledUser.id, urgentOnlyUser.id] } },
        orderBy: { userId: 'asc' },
      });
      expect(rows.map(({ userId, email, emailMode }) => ({ userId, email, emailMode }))).toEqual([
        { userId: enabledUser.id, email: true, emailMode: 'all' },
        { userId: optedOutUser.id, email: false, emailMode: 'off' },
        { userId: urgentOnlyUser.id, email: true, emailMode: 'urgent_only' },
      ]);

      const secondRun = await tx.$executeRawUnsafe(backfillSql);
      expect(secondRun).toBe(0);
    });
  });

  it('defines a valid partial retention index on readAt for visible read notifications', async () => {
    const rows = await prisma.$queryRaw<Array<{ indexdef: string; valid: boolean }>>`
      SELECT pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid
      FROM pg_index i
      JOIN pg_class idx ON idx.oid = i.indexrelid
      JOIN pg_class tbl ON tbl.oid = i.indrelid
      WHERE tbl.relname = 'Notification' AND idx.relname = 'Notification_retention_readAt_idx'
    `;

    expect(rows).toHaveLength(1);
    expect(rows[0]?.valid).toBe(true);
    expect(rows[0]?.indexdef).toContain('("readAt")');
    expect(rows[0]?.indexdef).toContain('WHERE ((visible = true) AND ("readAt" IS NOT NULL))');
  });

  it('plans the batched retention delete on Notification_retention_readAt_idx without a sequential scan', async () => {
    const cutoff = new Date('2025-01-01T00:00:00.000Z');
    const batchSize = 5_000;
    let plan = '';

    await rolledBack(prisma, async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      const rows = await tx.$queryRaw<Array<Record<string, string>>>(
        Prisma.sql`EXPLAIN DELETE FROM "Notification"
          WHERE id IN (SELECT id FROM "Notification" WHERE visible = true AND "readAt" < ${cutoff} LIMIT ${batchSize})`,
      );
      plan = rows.map((row) => Object.values(row).join(' ')).join('\n');
    });

    expect(plan).toContain('Notification_retention_readAt_idx');
    expect(plan).not.toMatch(/Seq Scan on "Notification"/);
  });

  it('defines a valid createdAt index and plans the hard retention delete without a sequential scan', async () => {
    const indexRows = await prisma.$queryRaw<Array<{ indexdef: string; valid: boolean }>>`
      SELECT pg_get_indexdef(i.indexrelid) AS indexdef, i.indisvalid AS valid
      FROM pg_index i
      JOIN pg_class idx ON idx.oid = i.indexrelid
      JOIN pg_class tbl ON tbl.oid = i.indrelid
      WHERE tbl.relname = 'Notification' AND idx.relname = 'Notification_createdAt_id_idx'
    `;

    expect(indexRows).toHaveLength(1);
    expect(indexRows[0]?.valid).toBe(true);
    expect(indexRows[0]?.indexdef).toContain('("createdAt", id)');

    const cutoff = new Date('2025-01-01T00:00:00.000Z');
    const batchSize = 5_000;
    let plan = '';

    await rolledBack(prisma, async (tx) => {
      const userIds = Array.from({ length: 40 }, (_, index) => `retention-plan-user-${index}`);
      await tx.user.createMany({
        data: userIds.map((id, index) => ({ id, email: `retention-plan-${index}@example.test` })),
      });
      await tx.notification.createMany({
        data: Array.from({ length: 400 }, (_, index) => ({
          userId: userIds[index % userIds.length]!,
          type: 'test.retention',
          idempotencyKey: `retention-key-${index}`,
          title: 'Title',
          body: 'Body',
          visible: index % 2 === 0,
          inboxHead: index % 3 === 0,
          createdAt:
            index < 10 ? new Date(Date.UTC(2024, 0, 1, 0, 0, index)) : new Date(Date.UTC(2026, 5, 1, 0, 0, index)),
        })),
      });
      await tx.$executeRawUnsafe('ANALYZE "Notification"');
      await tx.$executeRawUnsafe('SET LOCAL enable_seqscan = off');
      const rows = await tx.$queryRaw<Array<Record<string, string>>>(
        Prisma.sql`EXPLAIN DELETE FROM "Notification"
          WHERE id IN (SELECT id FROM "Notification" WHERE "createdAt" < ${cutoff} LIMIT ${batchSize})`,
      );
      plan = rows.map((row) => Object.values(row).join(' ')).join('\n');
    });

    expect(plan).toContain('Notification_createdAt_id_idx');
    expect(plan).not.toMatch(/Seq Scan on "Notification"/);
  });
});
