// proves the shipped account containment backfill sets User.createdByUserId only from a succeeded
// service-user.created event of a human actor. needs DATABASE_URL on the migrated test database.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { rolledBack, type Tx } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261218120000_account_containment/migration.sql', import.meta.url),
  'utf8',
);
const BACKFILL = MIGRATION_SQL.slice(MIGRATION_SQL.indexOf('UPDATE "User"')).trim();

describe('account containment migration (static SQL)', () => {
  it('carries the classification and rollback header', () => {
    expect(MIGRATION_SQL).toMatch(/^-- classification: /);
    expect(MIGRATION_SQL).toMatch(/^-- Rollback: /m);
  });

  it('ends with the backfill statement', () => {
    expect(BACKFILL.startsWith('UPDATE "User"')).toBe(true);
  });
});

describe.skipIf(!connectionString)('account containment creator backfill (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function createUser(tx: Tx, kind: 'Human' | 'Service', createdByUserId?: string) {
    return tx.user.create({ data: { email: `${randomUUID()}@example.test`, kind, createdByUserId } });
  }

  async function logCreated(tx: Tx, actorId: string, targetId: string, outcome: 'SUCCEEDED' | 'FAILED' | 'DENIED') {
    await tx.eventLog.create({
      data: {
        organizationId: randomUUID(),
        tier: 'EVIDENCE',
        durability: 'ATOMIC',
        resource: 'service-user',
        action: 'created',
        actionKey: 'service-user.created',
        actorType: 'UI',
        actorId,
        targetId,
        outcome,
      },
    });
  }

  async function creatorOf(tx: Tx, id: string): Promise<string | null> {
    const row = await tx.user.findUniqueOrThrow({ where: { id }, select: { createdByUserId: true } });
    return row.createdByUserId;
  }

  it('sets the creator of a service user from a succeeded event of a human actor', async () => {
    await rolledBack(prisma, async (tx) => {
      const human = await createUser(tx, 'Human');
      const target = await createUser(tx, 'Service');
      await logCreated(tx, human.id, target.id, 'SUCCEEDED');

      await tx.$executeRawUnsafe(BACKFILL);

      expect(await creatorOf(tx, target.id)).toBe(human.id);
    });
  });

  it('leaves the creator null for a failed or denied event', async () => {
    await rolledBack(prisma, async (tx) => {
      const human = await createUser(tx, 'Human');
      const failed = await createUser(tx, 'Service');
      const denied = await createUser(tx, 'Service');
      await logCreated(tx, human.id, failed.id, 'FAILED');
      await logCreated(tx, human.id, denied.id, 'DENIED');

      await tx.$executeRawUnsafe(BACKFILL);

      expect(await creatorOf(tx, failed.id)).toBeNull();
      expect(await creatorOf(tx, denied.id)).toBeNull();
    });
  });

  it('leaves the creator null when the actor is a service user', async () => {
    await rolledBack(prisma, async (tx) => {
      const serviceActor = await createUser(tx, 'Service');
      const target = await createUser(tx, 'Service');
      await logCreated(tx, serviceActor.id, target.id, 'SUCCEEDED');

      await tx.$executeRawUnsafe(BACKFILL);

      expect(await creatorOf(tx, target.id)).toBeNull();
    });
  });

  it('leaves a human target untouched', async () => {
    await rolledBack(prisma, async (tx) => {
      const human = await createUser(tx, 'Human');
      const humanTarget = await createUser(tx, 'Human');
      await logCreated(tx, human.id, humanTarget.id, 'SUCCEEDED');

      await tx.$executeRawUnsafe(BACKFILL);

      expect(await creatorOf(tx, humanTarget.id)).toBeNull();
    });
  });

  it('keeps a creator that is already set', async () => {
    await rolledBack(prisma, async (tx) => {
      const recorded = await createUser(tx, 'Human');
      const eventActor = await createUser(tx, 'Human');
      const target = await createUser(tx, 'Service', recorded.id);
      await logCreated(tx, eventActor.id, target.id, 'SUCCEEDED');

      await tx.$executeRawUnsafe(BACKFILL);

      expect(await creatorOf(tx, target.id)).toBe(recorded.id);
    });
  });

  it('updates nothing on a second run', async () => {
    await rolledBack(prisma, async (tx) => {
      const human = await createUser(tx, 'Human');
      const target = await createUser(tx, 'Service');
      await logCreated(tx, human.id, target.id, 'SUCCEEDED');
      await tx.$executeRawUnsafe(BACKFILL);

      const affected = await tx.$executeRawUnsafe(BACKFILL);

      expect(affected).toBe(0);
    });
  });
});
