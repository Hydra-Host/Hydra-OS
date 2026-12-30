// Checks the shipped Session.userId index migration is one CONCURRENTLY statement and that it is present in the migrated schema.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { migrationSql, migrationStatements } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const INDEX_SQL = migrationSql('20261222120000_session_user_id_index');

describe('session user id index migration (shipped SQL)', () => {
  it('builds the index as one lone CONCURRENTLY statement, so it does not block session writes', () => {
    expect(migrationStatements(INDEX_SQL)).toHaveLength(1);
    expect(INDEX_SQL).toMatch(/CREATE INDEX CONCURRENTLY "Session_userId_idx" ON "Session"\("userId"\)/);
  });
});

describe.skipIf(!connectionString)('session user id index in the migrated schema', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('indexes Session by userId', async () => {
    const rows = await prisma.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes WHERE tablename = 'Session' AND indexname = 'Session_userId_idx'
    `;
    expect(rows.map((row) => row.indexdef)).toEqual([expect.stringContaining('("userId")')]);
  });
});
