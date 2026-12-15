// Proves the shipped apikey operatorScopeGranted migration: the column is added with no default, so existing keys stay NULL.
// DB cases run inside a rolled-back transaction and skip without DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261123000000_add_api_key_operator_scope_granted/migration.sql', import.meta.url),
  'utf8',
);
const STATEMENTS = MIGRATION_SQL.split('\n')
  .filter((line) => !line.trimStart().startsWith('--'))
  .join(' ')
  .split(';')
  .map((statement) => statement.replace(/\s+/g, ' ').trim())
  .filter((statement) => statement !== '');

class Rollback extends Error {}

type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

async function rolledBack(prisma: PrismaClient, body: (tx: Tx) => Promise<void>): Promise<void> {
  await prisma
    .$transaction(async (tx) => {
      await body(tx);
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
}

describe('apikey operatorScopeGranted migration (static SQL)', () => {
  it('adds the column with no default, and sets the default in a later statement', () => {
    expect(STATEMENTS).toEqual([
      'ALTER TABLE "apikey" ADD COLUMN "operatorScopeGranted" BOOLEAN',
      'ALTER TABLE "apikey" ALTER COLUMN "operatorScopeGranted" SET DEFAULT false',
    ]);
  });

  it('never writes a value into an existing row', () => {
    expect(STATEMENTS.filter((statement) => /^\s*(UPDATE|INSERT)\b/i.test(statement))).toEqual([]);
    expect(STATEMENTS.filter((statement) => /\bNOT NULL\b/i.test(statement))).toEqual([]);
  });
});

describe.skipIf(!connectionString)('apikey operatorScopeGranted migration (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('leaves a key from before the column NULL and gives a later key false', async () => {
    let grants: Record<string, boolean | null> = {};

    await rolledBack(prisma, async (tx) => {
      const user = await tx.user.create({ data: { email: `operator-scope-${randomUUID()}@example.com` } });
      const before = await tx.apiKey.create({ data: { key: randomUUID(), userId: user.id } });
      const afterId = randomUUID();

      await tx.$executeRawUnsafe(`ALTER TABLE "apikey" DROP COLUMN "operatorScopeGranted"`);
      for (const statement of STATEMENTS) await tx.$executeRawUnsafe(statement);
      await tx.$executeRaw`INSERT INTO "apikey" ("id", "key", "userId", "updatedAt") VALUES (${afterId}, ${randomUUID()}, ${user.id}, now())`;

      const rows = await tx.apiKey.findMany({
        where: { id: { in: [before.id, afterId] } },
        select: { id: true, operatorScopeGranted: true },
      });
      grants = Object.fromEntries(rows.map((row) => [row.id === before.id ? 'before' : 'after', row.operatorScopeGranted]));
    });

    expect(grants).toEqual({ before: null, after: false });
  });
});
