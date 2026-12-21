// Runs the three shipped cable soft-delete migrations against a rewound schema, twice: the backfill stamps cables on
// dead devices, a port then takes a second termination, and a re-run on an already-migrated schema is a no-op.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { inTransaction, migrationSql, migrationStatements } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const SOFT_DELETE_SQL = migrationSql('20261107100000_cable_soft_delete');
const INDEX_SQL = migrationSql('20261107100100_cable_termination_port_index');
const DROP_UNIQUE_SQL = migrationSql('20261107100200_cable_termination_drop_port_unique');

class Rollback extends Error {}

describe.skipIf(!connectionString)('cable soft delete migration (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('builds the port index and drops the unique as lone CONCURRENTLY statements, so neither blocks cable writes', () => {
    for (const sql of [INDEX_SQL, DROP_UNIQUE_SQL]) {
      expect(migrationStatements(sql)).toHaveLength(1);
      expect(sql).toMatch(/ CONCURRENTLY IF (NOT )?EXISTS /);
    }
  });

  it('stamps cables on soft-deleted devices, lets a port take a second cable, and re-runs as a no-op', async () => {
    let deadCable: { deletedAt: Date | null; deviceDeletedAt: Date | null } | undefined;
    let liveCableDeletedAt: Date | null | undefined;
    let secondTerminationInserted = false;
    let indexes: string[] = [];

    await prisma
      .$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TABLE "Cable" DROP COLUMN "deletedAt"`);
        await tx.$executeRawUnsafe(`DROP INDEX "CableTermination_terminationType_terminationId_idx"`);
        await tx.$executeRawUnsafe(
          `CREATE UNIQUE INDEX "CableTermination_terminationType_terminationId_key" ON "CableTermination"("terminationType", "terminationId")`,
        );

        const [dead, live, peer] = [randomUUID(), randomUUID(), randomUUID()];
        const [deadPort, livePort, peerPortA, peerPortB] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
        const [deadCableId, liveCableId, secondCableId] = [randomUUID(), randomUUID(), randomUUID()];
        await tx.$executeRawUnsafe(
          `INSERT INTO "Device" (id, name, "deletedAt", "updatedAt") VALUES
             ($1, $1, '2026-01-02 03:04:05', now()), ($2, $2, NULL, now()), ($3, $3, NULL, now())`,
          dead,
          live,
          peer,
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO "Interface" (id, "deviceId", name, "updatedAt") VALUES
             ($1, $5, 'eth0', now()), ($2, $6, 'eth0', now()),
             ($3, $7, 'eth0', now()), ($4, $7, 'eth1', now())`,
          deadPort,
          livePort,
          peerPortA,
          peerPortB,
          dead,
          live,
          peer,
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO "Cable" (id, "updatedAt") VALUES ($1, now()), ($2, now())`,
          deadCableId,
          liveCableId,
        );
        await tx.$executeRawUnsafe(
          `INSERT INTO "CableTermination" (id, "cableId", "cableSide", "terminationType", "terminationId") VALUES
             (gen_random_uuid(), $1, 'A', 'INTERFACE', $3), (gen_random_uuid(), $1, 'B', 'INTERFACE', $5),
             (gen_random_uuid(), $2, 'A', 'INTERFACE', $4), (gen_random_uuid(), $2, 'B', 'INTERFACE', $6)`,
          deadCableId,
          liveCableId,
          deadPort,
          livePort,
          peerPortA,
          peerPortB,
        );

        for (let run = 0; run < 2; run += 1) {
          await tx.$executeRawUnsafe(SOFT_DELETE_SQL);
          await tx.$executeRawUnsafe(inTransaction(INDEX_SQL));
          await tx.$executeRawUnsafe(inTransaction(DROP_UNIQUE_SQL));
        }

        const cables = await tx.$queryRawUnsafe<Array<{ id: string; deletedAt: Date | null }>>(
          `SELECT id, "deletedAt" FROM "Cable" WHERE id IN ($1, $2)`,
          deadCableId,
          liveCableId,
        );
        const [device] = await tx.$queryRawUnsafe<Array<{ deletedAt: Date | null }>>(
          `SELECT "deletedAt" FROM "Device" WHERE id = $1`,
          dead,
        );
        deadCable = {
          deletedAt: cables.find((c) => c.id === deadCableId)?.deletedAt ?? null,
          deviceDeletedAt: device?.deletedAt ?? null,
        };
        liveCableDeletedAt = cables.find((c) => c.id === liveCableId)?.deletedAt;

        await tx.$executeRawUnsafe(`INSERT INTO "Cable" (id, "updatedAt") VALUES ($1, now())`, secondCableId);
        await tx.$executeRawUnsafe(
          `INSERT INTO "CableTermination" (id, "cableId", "cableSide", "terminationType", "terminationId")
           VALUES (gen_random_uuid(), $1, 'A', 'INTERFACE', $2)`,
          secondCableId,
          livePort,
        );
        secondTerminationInserted = true;

        const rows = await tx.$queryRawUnsafe<Array<{ indexname: string }>>(
          `SELECT indexname FROM pg_indexes WHERE tablename = 'CableTermination'`,
        );
        indexes = rows.map((row) => row.indexname);
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });

    expect(deadCable?.deviceDeletedAt).toBeInstanceOf(Date);
    expect(deadCable?.deletedAt).toEqual(deadCable?.deviceDeletedAt);
    expect(liveCableDeletedAt).toBeNull();
    expect(secondTerminationInserted).toBe(true);
    expect(indexes).not.toContain('CableTermination_terminationType_terminationId_key');
    expect(indexes).toContain('CableTermination_terminationType_terminationId_idx');
  });
});
