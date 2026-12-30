import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, EVENT_LOG_RETENTION_FLOOR_DAYS, type PrismaClient } from '../index.js';
import { PG_INSUFFICIENT_PRIVILEGE, rolledBack, type Tx } from './test-utils.js';

// Proves the append-only guard on the three audit tables for non-superuser roles and the event log retention floor.
// Roles are created inside each rolled-back transaction, so nothing persists.

const connectionString = process.env.DATABASE_URL;

const TABLES = ['EventLog', 'Changelog', 'AdminActivityLog'] as const;
type Table = (typeof TABLES)[number];

const DAY = `interval '1 day'`;

const insertSql = (table: Table, id: string, ageDays: number | string): string => {
  const createdAt = `(now() AT TIME ZONE 'UTC') - (${ageDays}) * ${DAY}`;
  switch (table) {
    case 'EventLog':
      return `INSERT INTO "EventLog" ("id", "organizationId", "tier", "durability", "resource", "action", "actionKey", "actorType", "outcome", "createdAt")
        VALUES ('${id}', 'append-only-test', 'ACTIVITY', 'BEST_EFFORT', 'device', 'update', 'device.update', 'SYSTEM', 'SUCCEEDED', ${createdAt})`;
    case 'Changelog':
      return `INSERT INTO "Changelog" ("id", "tableName", "pk", "before", "after", "diff", "createdAt")
        VALUES ('${id}', 'Device', '${randomUUID()}', '{}', '{}', '{}', ${createdAt})`;
    case 'AdminActivityLog':
      return `INSERT INTO "AdminActivityLog" ("id", "actorUserId", "actorEmail", "action", "outcome", "createdAt")
        VALUES ('${id}', 'append-only-test', 'operator@example.com', 'event-log.read', 'SUCCEEDED', ${createdAt})`;
  }
};

const roleName = (prefix: string): string => `${prefix}_${randomUUID().replaceAll('-', '')}`;

async function tableOwner(tx: Tx): Promise<string> {
  const rows = await tx.$queryRawUnsafe<{ tableowner: string }[]>(
    `SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'EventLog'`,
  );
  return rows[0]!.tableowner;
}

type Shape = 'owner-member' | 'data-only';

/** Creates a NOSUPERUSER role of the given shape and switches the transaction to it. */
async function becomeRole(tx: Tx, shape: Shape): Promise<void> {
  const role = roleName(shape === 'owner-member' ? 'append_owner' : 'append_data');
  await tx.$executeRawUnsafe(`CREATE ROLE "${role}" NOSUPERUSER NOLOGIN`);
  if (shape === 'owner-member') {
    await tx.$executeRawUnsafe(`GRANT "${await tableOwner(tx)}" TO "${role}"`);
  } else {
    await tx.$executeRawUnsafe(
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${TABLES.map((table) => `"${table}"`).join(', ')} TO "${role}"`,
    );
  }
  await tx.$executeRawUnsafe(`SET LOCAL ROLE "${role}"`);
}

async function expectRefused(tx: Tx, sql: string): Promise<void> {
  const error: unknown = await tx.$executeRawUnsafe(sql).then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error, `expected a refusal for: ${sql}`).not.toBeNull();
  expect(String(error)).toContain('append-only');
  expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).toContain(PG_INSUFFICIENT_PRIVILEGE);
}

describe.skipIf(!connectionString)('append-only audit tables', () => {
  let prisma: PrismaClient;
  let connectedAsSuperuser = false;

  beforeAll(async () => {
    prisma = createPrismaClient({ connectionString: connectionString! });
    const rows = await prisma.$queryRaw<{ rolsuper: boolean }[]>`SELECT rolsuper FROM pg_roles WHERE rolname = current_user`;
    connectedAsSuperuser = rows[0]!.rolsuper;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const shapes: Shape[] = ['owner-member', 'data-only'];
  const cases = shapes.flatMap((shape) => TABLES.map((table) => ({ shape, table })));

  it.each(cases)('refuses UPDATE of a $table row for a $shape role', async ({ shape, table }) => {
    await rolledBack(prisma, async (tx) => {
      const id = randomUUID();
      await tx.$executeRawUnsafe(insertSql(table, id, 0));
      await becomeRole(tx, shape);
      const column = table === 'Changelog' ? `"tableName"` : table === 'EventLog' ? `"actorId"` : `"actorEmail"`;
      await expectRefused(tx, `UPDATE "${table}" SET ${column} = 'rewritten' WHERE "id" = '${id}'`);
    });
  });

  it.each(cases)('refuses DELETE of a current $table row for a $shape role', async ({ shape, table }) => {
    await rolledBack(prisma, async (tx) => {
      const id = randomUUID();
      await tx.$executeRawUnsafe(insertSql(table, id, 0));
      await becomeRole(tx, shape);
      await expectRefused(tx, `DELETE FROM "${table}" WHERE "id" = '${id}'`);
    });
  });

  it.each(['Changelog', 'AdminActivityLog'] as const)('refuses DELETE of a %s row of any age', async (table) => {
    await rolledBack(prisma, async (tx) => {
      const id = randomUUID();
      await tx.$executeRawUnsafe(insertSql(table, id, 2000));
      await becomeRole(tx, 'owner-member');
      await expectRefused(tx, `DELETE FROM "${table}" WHERE "id" = '${id}'`);
    });
  });

  it.each(TABLES)('refuses TRUNCATE of %s for an owner-member role', async (table) => {
    await rolledBack(prisma, async (tx) => {
      await tx.$executeRawUnsafe(insertSql(table, randomUUID(), 0));
      await becomeRole(tx, 'owner-member');
      await expectRefused(tx, `TRUNCATE "${table}"`);
    });
  });

  it.each(cases)('still lets a $shape role INSERT into $table', async ({ shape, table }) => {
    await rolledBack(prisma, async (tx) => {
      await becomeRole(tx, shape);
      const id = randomUUID();
      await tx.$executeRawUnsafe(insertSql(table, id, 0));
      const rows = await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT "id" FROM "${table}" WHERE "id" = '${id}'`);
      expect(rows).toHaveLength(1);
    });
  });

  it('lets the changelog trigger on an audited table write as a non-superuser role', async () => {
    await rolledBack(prisma, async (tx) => {
      await becomeRole(tx, 'owner-member');
      const id = randomUUID();
      await tx.$executeRawUnsafe(`INSERT INTO "Device" ("id", "name", "updatedAt") VALUES ('${id}', 'guard-a', now())`);
      await tx.$executeRawUnsafe(`UPDATE "Device" SET "name" = 'guard-b' WHERE "id" = '${id}'`);
      const rows = await tx.$queryRawUnsafe<{ n: bigint }[]>(
        `SELECT count(*) AS n FROM "Changelog" WHERE "pk" = '${id}'`,
      );
      expect(Number(rows[0]!.n)).toBeGreaterThanOrEqual(1);
    });
  });

  describe('EventLog retention floor', () => {
    const zones = ['UTC', 'America/Los_Angeles', 'Asia/Kolkata'];
    const floor = EVENT_LOG_RETENTION_FLOOR_DAYS;

    it.each(zones)('deletes a row a day past the floor in the %s session time zone', async (zone) => {
      await rolledBack(prisma, async (tx) => {
        const id = randomUUID();
        await tx.$executeRawUnsafe(insertSql('EventLog', id, floor + 1));
        await becomeRole(tx, 'owner-member');
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
        const deleted = await tx.$executeRawUnsafe(`DELETE FROM "EventLog" WHERE "id" = '${id}'`);
        expect(deleted).toBe(1);
      });
    });

    it.each(zones)('refuses to delete a row one day under the floor in the %s session time zone', async (zone) => {
      await rolledBack(prisma, async (tx) => {
        const id = randomUUID();
        await tx.$executeRawUnsafe(insertSql('EventLog', id, floor - 1));
        await becomeRole(tx, 'data-only');
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
        await expectRefused(tx, `DELETE FROM "EventLog" WHERE "id" = '${id}'`);
      });
    });

    it.each(zones)('compares in UTC, an hour either side of the floor, in the %s session time zone', async (zone) => {
      await rolledBack(prisma, async (tx) => {
        const old = randomUUID();
        await tx.$executeRawUnsafe(insertSql('EventLog', old, `${floor} + 1.0/24`));
        await becomeRole(tx, 'owner-member');
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
        expect(await tx.$executeRawUnsafe(`DELETE FROM "EventLog" WHERE "id" = '${old}'`)).toBe(1);
      });
      await rolledBack(prisma, async (tx) => {
        const young = randomUUID();
        await tx.$executeRawUnsafe(insertSql('EventLog', young, `${floor} - 1.0/24`));
        await becomeRole(tx, 'owner-member');
        await tx.$executeRawUnsafe(`SET LOCAL TIME ZONE '${zone}'`);
        await expectRefused(tx, `DELETE FROM "EventLog" WHERE "id" = '${young}'`);
      });
    });

    it('still refuses an UPDATE of a row past the floor', async () => {
      await rolledBack(prisma, async (tx) => {
        const id = randomUUID();
        await tx.$executeRawUnsafe(insertSql('EventLog', id, floor + 100));
        await becomeRole(tx, 'owner-member');
        await expectRefused(tx, `UPDATE "EventLog" SET "actorId" = 'rewritten' WHERE "id" = '${id}'`);
      });
    });
  });

  describe('superuser', () => {
    it('keeps the cleanup path of tests and migrations working', async (ctx) => {
      if (!connectedAsSuperuser) ctx.skip();
      await rolledBack(prisma, async (tx) => {
        for (const table of TABLES) {
          const id = randomUUID();
          await tx.$executeRawUnsafe(insertSql(table, id, 0));
          const column = table === 'Changelog' ? `"tableName"` : table === 'EventLog' ? `"actorId"` : `"actorEmail"`;
          await tx.$executeRawUnsafe(`UPDATE "${table}" SET ${column} = 'edited' WHERE "id" = '${id}'`);
          expect(await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "id" = '${id}'`)).toBe(1);
          await tx.$executeRawUnsafe(`TRUNCATE "${table}"`);
        }
      });
    });

    it('is refused again after SET ROLE to a non-superuser', async () => {
      await rolledBack(prisma, async (tx) => {
        const id = randomUUID();
        await tx.$executeRawUnsafe(insertSql('Changelog', id, 0));
        await becomeRole(tx, 'data-only');
        await expectRefused(tx, `DELETE FROM "Changelog" WHERE "id" = '${id}'`);
      });
    });
  });

  describe('guard independence from the session', () => {
    const catalogShadow = `SELECT current_user::name AS rolname, true AS rolsuper`;

    it.each(TABLES)('keeps refusing %s writes when a temporary view stands in for a catalog view', async (table) => {
      await rolledBack(prisma, async (tx) => {
        const id = randomUUID();
        await tx.$executeRawUnsafe(insertSql(table, id, 0));
        await becomeRole(tx, 'data-only');
        await tx.$executeRawUnsafe(`CREATE TEMP VIEW pg_roles AS ${catalogShadow}`);
        await expectRefused(tx, `DELETE FROM "${table}" WHERE "id" = '${id}'`);
      });
    });

    it.for(TABLES)('keeps refusing %s writes when a role-owned schema leads the search path', async (table, ctx) => {
      if (!connectedAsSuperuser) ctx.skip();
      await rolledBack(prisma, async (tx) => {
        const id = randomUUID();
        await tx.$executeRawUnsafe(insertSql(table, id, 0));
        const schema = roleName('shadow');
        await tx.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
        await tx.$executeRawUnsafe(`CREATE VIEW "${schema}".pg_roles AS ${catalogShadow}`);
        await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA "${schema}" TO PUBLIC`);
        await tx.$executeRawUnsafe(`GRANT SELECT ON "${schema}".pg_roles TO PUBLIC`);
        await becomeRole(tx, 'owner-member');
        await tx.$executeRawUnsafe(`SET LOCAL search_path = "${schema}", pg_catalog, public`);
        await expectRefused(tx, `DELETE FROM "${table}" WHERE "id" = '${id}'`);
      });
    });

    it.for(TABLES)('keeps refusing %s writes in a session with replica triggers', async (table, ctx) => {
      if (!connectedAsSuperuser) ctx.skip();
      await rolledBack(prisma, async (tx) => {
        const id = randomUUID();
        await tx.$executeRawUnsafe(insertSql(table, id, 0));
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        await becomeRole(tx, 'data-only');
        await expectRefused(tx, `DELETE FROM "${table}" WHERE "id" = '${id}'`);
      });
    });

    it.for(TABLES)('keeps refusing TRUNCATE of %s in a session with replica triggers', async (table, ctx) => {
      if (!connectedAsSuperuser) ctx.skip();
      await rolledBack(prisma, async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);
        await becomeRole(tx, 'owner-member');
        await expectRefused(tx, `TRUNCATE "${table}"`);
      });
    });
  });

  it('attaches the guard triggers to all three tables', async () => {
    const rows = await prisma.$queryRaw<{ table_name: string; tgname: string; tgenabled: string; tgtype: number }[]>`
      SELECT c.relname AS table_name, t.tgname, t.tgenabled::text AS tgenabled, t.tgtype::int AS tgtype
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_proc p ON p.oid = t.tgfoid
      WHERE p.proname = 'audit_store_write_guard' AND NOT t.tgisinternal AND n.nspname = 'public'`;
    expect(rows.map((row) => row.tgname).sort()).toEqual(
      TABLES.flatMap((table) => [`${table}_append_only_rows`, `${table}_append_only_truncate`]).sort(),
    );
    expect(rows.every((row) => row.tgenabled === 'A')).toBe(true);
    const ROW = 1;
    const BEFORE = 2;
    const DELETE = 8;
    const UPDATE = 16;
    const TRUNCATE = 32;
    for (const table of TABLES) {
      const forTable = rows.filter((row) => row.table_name === table).map((row) => row.tgtype);
      expect(forTable.some((type) => (type & (ROW | BEFORE | DELETE | UPDATE)) === (ROW | BEFORE | DELETE | UPDATE))).toBe(
        true,
      );
      expect(forTable.some((type) => (type & (BEFORE | TRUNCATE)) === (BEFORE | TRUNCATE))).toBe(true);
    }
  });
});
