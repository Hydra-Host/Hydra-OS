// A soft deleted circuit side must not block a new side A or Z: the active side unique index is partial.
import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { PG_UNIQUE_VIOLATION, extractPgErrorCode, migrationSql, migrationStatements, rolledBack } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const migrationsDir = new URL('../../prisma/migrations/', import.meta.url);

const CREATE_PARTIAL = '20261219120900_circuit_termination_active_side_unique';
const CHECK_PARTIAL = '20261219121000_circuit_termination_check_active_side_unique';
const DROP_FULL = '20261219121100_circuit_termination_drop_side_unique';
const PARTIAL_INDEX = 'CircuitTermination_active_circuitId_termSide_unique';

describe('circuit termination soft delete migrations', () => {
  it('builds the partial unique index and drops the full one as lone CONCURRENTLY statements', () => {
    for (const name of [CREATE_PARTIAL, DROP_FULL]) {
      const sql = migrationSql(name);
      expect(migrationStatements(sql)).toHaveLength(1);
      expect(sql).toMatch(/ CONCURRENTLY IF (NOT )?EXISTS /);
    }
  });

  it('checks the partial index is valid after it is built and before the full one is dropped', () => {
    const order = readdirSync(migrationsDir).sort();
    expect(order.indexOf(CREATE_PARTIAL)).toBeLessThan(order.indexOf(CHECK_PARTIAL));
    expect(order.indexOf(CHECK_PARTIAL)).toBe(order.indexOf(DROP_FULL) - 1);
    const sql = migrationSql(CHECK_PARTIAL);
    expect(sql).toContain(`to_regclass('"${PARTIAL_INDEX}"')`);
    expect(sql).toMatch(/indisvalid[\s\S]*RAISE EXCEPTION/);
  });

  if (!connectionString) {
    it.todo('skipped: DATABASE_URL not set, the index assertions require a live Postgres instance');
    return;
  }

  let prisma: PrismaClient;
  const circuitIds: string[] = [];
  let providerId: string;
  let circuitTypeId: string;

  const newCircuit = async () => {
    const circuit = await prisma.circuit.create({
      data: { cid: `ct-soft-${randomUUID()}`, providerId, circuitTypeId },
    });
    circuitIds.push(circuit.id);
    return circuit;
  };

  beforeAll(async () => {
    prisma = createPrismaClient({ connectionString: connectionString! });
    const suffix = randomUUID();
    providerId = (await prisma.provider.create({ data: { name: `ct-soft-${suffix}`, slug: `ct-soft-${suffix}` } })).id;
    circuitTypeId = (
      await prisma.circuitType.create({ data: { name: `ct-soft-${suffix}`, slug: `ct-soft-${suffix}` } })
    ).id;
  });

  afterAll(async () => {
    await prisma.circuit.deleteMany({ where: { id: { in: circuitIds } } });
    await prisma.circuitType.delete({ where: { id: circuitTypeId } });
    await prisma.provider.delete({ where: { id: providerId } });
    await prisma.$disconnect();
  });

  it('passes the partial index check on a migrated database and stops when the index is missing', async () => {
    await expect(prisma.$executeRawUnsafe(migrationSql(CHECK_PARTIAL))).resolves.toBeDefined();
    const missing = migrationSql(CHECK_PARTIAL).replaceAll(PARTIAL_INDEX, `missing_${randomUUID()}`);
    await expect(prisma.$executeRawUnsafe(missing)).rejects.toThrow(/is missing or invalid/);
  });

  it('stops when the index exists but is invalid, as a cancelled CONCURRENTLY build leaves it', async () => {
    const invalid = `invalid_${randomUUID()}`;
    const check = migrationSql(CHECK_PARTIAL).replaceAll(PARTIAL_INDEX, invalid);
    const run = rolledBack(prisma, async (tx) => {
      // An ON ONLY index of a partitioned table with a partition stays INVALID, and needs no superuser.
      await tx.$executeRawUnsafe('CREATE TEMP TABLE ct_soft_parts (id int) PARTITION BY LIST (id)');
      await tx.$executeRawUnsafe('CREATE TEMP TABLE ct_soft_parts_1 PARTITION OF ct_soft_parts FOR VALUES IN (1)');
      await tx.$executeRawUnsafe(`CREATE INDEX "${invalid}" ON ONLY ct_soft_parts (id)`);
      const [index] = await tx.$queryRawUnsafe<{ indisvalid: boolean }[]>(
        `SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass('"${invalid}"')`,
      );
      expect(index?.indisvalid).toBe(false);
      await tx.$executeRawUnsafe(check);
    });
    await expect(run).rejects.toThrow(/is missing or invalid/);
  });

  it('rejects a second live side A on one circuit', async () => {
    const circuit = await newCircuit();
    await prisma.circuitTermination.create({ data: { circuitId: circuit.id, termSide: 'A' } });

    const error = await prisma.circuitTermination
      .create({ data: { circuitId: circuit.id, termSide: 'A' } })
      .then(() => null)
      .catch((e: unknown) => e);

    expect(error).not.toBeNull();
    expect(extractPgErrorCode(error)).toMatch(new RegExp(`^(${PG_UNIQUE_VIOLATION}|P2002)$`));
  });

  it('lets a new side A and Z reuse a soft deleted side', async () => {
    const circuit = await newCircuit();
    const old = await prisma.circuitTermination.create({ data: { circuitId: circuit.id, termSide: 'A' } });
    await prisma.circuitTermination.update({ where: { id: old.id }, data: { deletedAt: new Date() } });

    const fresh = await prisma.circuitTermination.create({ data: { circuitId: circuit.id, termSide: 'A' } });
    const other = await prisma.circuitTermination.create({ data: { circuitId: circuit.id, termSide: 'Z' } });

    expect(fresh.deletedAt).toBeNull();
    expect(fresh.id).not.toBe(old.id);
    expect(other.termSide).toBe('Z');
  });
});
