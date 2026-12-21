// Replays the shipped rack soft-delete migrations on a rewound schema: the three uniques turn partial, a deleted
// rack or position releases its name, facility ID and slot, and a re-run on a migrated schema is a no-op.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { inTransaction, migrationSql, migrationStatements, rolledBack, type Tx } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const COLUMNS_SQL = migrationSql('20261219120000_rack_soft_delete_columns');
const CONCURRENT_SQL = [
  '20261219120100_rack_active_zone_name_unique',
  '20261219120200_rack_active_zone_facility_id_unique',
  '20261219120300_rack_assignment_active_position_unique',
  '20261219120400_drop_rack_zone_name_key',
  '20261219120500_drop_rack_zone_facility_id_key',
  '20261219120600_drop_rack_assignment_position_key',
].map(migrationSql);

const runMigrations = async (tx: Tx) => {
  for (const sql of [COLUMNS_SQL, ...CONCURRENT_SQL.map(inTransaction)]) {
    for (const statement of migrationStatements(sql)) await tx.$executeRawUnsafe(statement);
  }
};

/** The unique index a failing statement violated; a savepoint keeps the surrounding transaction usable. */
const violatedIndex = async (tx: Tx, sql: string, ...params: unknown[]): Promise<string | null> => {
  await tx.$executeRawUnsafe('SAVEPOINT attempt');
  try {
    await tx.$executeRawUnsafe(sql, ...params);
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT attempt');
    return null;
  } catch (error) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT attempt');
    const message = error instanceof Error ? error.message : String(error);
    return /unique constraint "([^"]+)"/.exec(message)?.[1] ?? `other: ${message}`;
  }
};

describe.skipIf(!connectionString)('rack soft delete migration (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('builds each index and drops each old unique as a lone CONCURRENTLY statement, so none blocks rack writes', () => {
    for (const sql of CONCURRENT_SQL) {
      expect(migrationStatements(sql)).toHaveLength(1);
      expect(sql).toMatch(/ CONCURRENTLY IF (NOT )?EXISTS /);
    }
  });

  it('turns the rack and slot uniques partial, releases them on delete, and re-runs as a no-op', async () => {
    const result = await rolledBack(prisma, async (tx) => {
      await tx.$executeRawUnsafe(`DROP INDEX "Rack_active_zoneId_name_unique"`);
      await tx.$executeRawUnsafe(`DROP INDEX "Rack_active_zoneId_facilityId_unique"`);
      await tx.$executeRawUnsafe(`DROP INDEX "DeviceRackAssignment_active_rackId_position_face_unique"`);
      await tx.$executeRawUnsafe(`ALTER TABLE "Rack" DROP COLUMN "deletedAt"`);
      await tx.$executeRawUnsafe(`ALTER TABLE "DeviceRackAssignment" DROP COLUMN "deletedAt"`);
      await tx.$executeRawUnsafe(`CREATE UNIQUE INDEX "Rack_zoneId_name_key" ON "Rack"("zoneId", "name")`);
      await tx.$executeRawUnsafe(`CREATE UNIQUE INDEX "Rack_zoneId_facilityId_key" ON "Rack"("zoneId", "facilityId")`);
      await tx.$executeRawUnsafe(
        `CREATE UNIQUE INDEX "DeviceRackAssignment_rackId_position_face_key" ON "DeviceRackAssignment"("rackId", "position", "face")`,
      );

      const [org, zone, rack, rackTwo, deviceA, deviceB] = Array.from({ length: 6 }, () => randomUUID());
      await tx.$executeRawUnsafe(
        `INSERT INTO "Organization" (id, name, "tenantType", "createdAt") VALUES ($1, $1, 'SupplyCustomer', now())`,
        org,
      );
      await tx.$executeRawUnsafe(
        `INSERT INTO "Zone" (id, name, "organizationId", "createdAt", "updatedAt") VALUES ($1, $1, $2, now(), now())`,
        zone,
        org,
      );
      await tx.$executeRawUnsafe(
        `INSERT INTO "Device" (id, name, "updatedAt") VALUES ($1, $1, now()), ($2, $2, now())`,
        deviceA,
        deviceB,
      );
      await tx.$executeRawUnsafe(
        `INSERT INTO "Rack" (id, name, "facilityId", "zoneId", "updatedAt") VALUES ($1, 'R1', 'F1', $2, now())`,
        rack,
        zone,
      );
      await tx.$executeRawUnsafe(
        `INSERT INTO "DeviceRackAssignment" (id, position, face, "heightU", "deviceId", "rackId", "updatedAt")
         VALUES (gen_random_uuid(), 5, 'FRONT', 1, $1, $2, now())`,
        deviceA,
        rack,
      );

      for (let run = 0; run < 2; run += 1) await runMigrations(tx);

      const columns = await tx.$queryRawUnsafe<Array<{ table_name: string; is_nullable: string }>>(
        `SELECT table_name, is_nullable FROM information_schema.columns
          WHERE column_name = 'deletedAt' AND table_name IN ('Rack', 'DeviceRackAssignment')`,
      );
      const indexes = await tx.$queryRawUnsafe<Array<{ indexname: string; indexdef: string }>>(
        `SELECT indexname, indexdef FROM pg_indexes WHERE tablename IN ('Rack', 'DeviceRackAssignment')`,
      );

      const insertRack = (name: string, facilityId: string | null) =>
        violatedIndex(
          tx,
          `INSERT INTO "Rack" (id, name, "facilityId", "zoneId", "updatedAt") VALUES ($1, $2, $3, $4, now())`,
          rackTwo,
          name,
          facilityId,
          zone,
        );
      const insertSlot = () =>
        violatedIndex(
          tx,
          `INSERT INTO "DeviceRackAssignment" (id, position, face, "heightU", "deviceId", "rackId", "updatedAt")
           VALUES (gen_random_uuid(), 5, 'FRONT', 1, $1, $2, now())`,
          deviceB,
          rack,
        );

      const whileLive = {
        name: await insertRack('R1', null),
        facilityId: await insertRack('R2', 'F1'),
        slot: await insertSlot(),
        distinctFacility: await insertRack('R2', 'F2'),
      };
      await tx.$executeRawUnsafe(`DELETE FROM "Rack" WHERE id = $1`, rackTwo);

      await tx.$executeRawUnsafe(`UPDATE "DeviceRackAssignment" SET "deletedAt" = now() WHERE "rackId" = $1`, rack);
      const slotAfterDelete = await insertSlot();
      await tx.$executeRawUnsafe(`UPDATE "Rack" SET "deletedAt" = now() WHERE id = $1`, rack);
      const nameAfterDelete = await insertRack('R1', 'F1');

      return { columns, indexes, whileLive, slotAfterDelete, nameAfterDelete };
    });

    expect(result.columns.map((c) => c.is_nullable)).toEqual(['YES', 'YES']);
    const names = result.indexes.map((i) => i.indexname);
    expect(names).not.toContain('Rack_zoneId_name_key');
    expect(names).not.toContain('Rack_zoneId_facilityId_key');
    expect(names).not.toContain('DeviceRackAssignment_rackId_position_face_key');
    expect(names).toContain('DeviceRackAssignment_deviceId_key');
    for (const name of [
      'Rack_active_zoneId_name_unique',
      'Rack_active_zoneId_facilityId_unique',
      'DeviceRackAssignment_active_rackId_position_face_unique',
    ]) {
      expect(result.indexes.find((i) => i.indexname === name)?.indexdef).toMatch(/WHERE \("deletedAt" IS NULL\)/);
    }

    expect(result.whileLive).toEqual({
      name: 'Rack_active_zoneId_name_unique',
      facilityId: 'Rack_active_zoneId_facilityId_unique',
      slot: 'DeviceRackAssignment_active_rackId_position_face_unique',
      distinctFacility: null,
    });
    expect(result.slotAfterDelete).toBeNull();
    expect(result.nameAfterDelete).toBeNull();
  });
});
