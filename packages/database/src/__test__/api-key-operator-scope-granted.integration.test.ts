// Proves the two apikey operatorScopeGranted migrations: the first adds the column and leaves existing keys NULL, the
// second writes false into each NULL row and makes the column NOT NULL. DB cases run in a rolled-back transaction and skip without DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';

const connectionString = process.env.DATABASE_URL;

function statementsOf(migration: string): string[] {
  const sql = readFileSync(new URL(`../../prisma/migrations/${migration}/migration.sql`, import.meta.url), 'utf8');
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join(' ')
    .split(';')
    .map((statement) => statement.replace(/\s+/g, ' ').trim())
    .filter((statement) => statement !== '');
}

const ADD_COLUMN = statementsOf('20261123000000_add_api_key_operator_scope_granted');
const NOT_NULL = statementsOf('20261216120000_api_key_operator_scope_granted_not_null');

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

describe('apikey operatorScopeGranted migrations (static SQL)', () => {
  it('adds the column with no default, and sets the default in a later statement', () => {
    expect(ADD_COLUMN).toEqual([
      'ALTER TABLE "apikey" ADD COLUMN "operatorScopeGranted" BOOLEAN',
      'ALTER TABLE "apikey" ALTER COLUMN "operatorScopeGranted" SET DEFAULT false',
    ]);
  });

  it('writes false into each NULL row before it makes the column NOT NULL', () => {
    expect(NOT_NULL).toEqual([
      "SET LOCAL lock_timeout = '5s'",
      'UPDATE "apikey" SET "operatorScopeGranted" = false WHERE "operatorScopeGranted" IS NULL',
      'ALTER TABLE "apikey" ALTER COLUMN "operatorScopeGranted" SET NOT NULL',
    ]);
  });
});

describe.skipIf(!connectionString)('apikey operatorScopeGranted migrations (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('gives a key from before the marker false and makes the column NOT NULL', async () => {
    let grants: Record<string, boolean> = {};
    let nullable: unknown;

    await rolledBack(prisma, async (tx) => {
      const user = await tx.user.create({ data: { email: `operator-scope-${randomUUID()}@example.com` } });
      const before = await tx.apiKey.create({ data: { key: randomUUID(), userId: user.id } });
      const afterId = randomUUID();

      await tx.$executeRawUnsafe(`ALTER TABLE "apikey" DROP COLUMN "operatorScopeGranted"`);
      for (const statement of ADD_COLUMN) await tx.$executeRawUnsafe(statement);
      await tx.$executeRaw`INSERT INTO "apikey" ("id", "key", "userId", "updatedAt") VALUES (${afterId}, ${randomUUID()}, ${user.id}, now())`;
      for (const statement of NOT_NULL) await tx.$executeRawUnsafe(statement);

      const rows = await tx.apiKey.findMany({
        where: { id: { in: [before.id, afterId] } },
        select: { id: true, operatorScopeGranted: true },
      });
      grants = Object.fromEntries(rows.map((row) => [row.id === before.id ? 'before' : 'after', row.operatorScopeGranted]));
      const columns = await tx.$queryRaw<{ is_nullable: string }[]>`
        SELECT is_nullable FROM information_schema.columns WHERE table_name = 'apikey' AND column_name = 'operatorScopeGranted'`;
      nullable = columns[0]?.is_nullable;
    });

    expect(grants).toEqual({ before: false, after: false });
    expect(nullable).toBe('NO');
  });
});
