import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { rolledBack, type Tx } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261218100000_drop_admin_bulk_upsert_permission/migration.sql', import.meta.url),
  'utf8',
);
const STATEMENTS = MIGRATION_SQL.split(';')
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0);

const RETIRED_KEY = { resource: 'admin.bulk-upsert', action: 'write' };
const OTHER_KEY = { resource: 'admin.dcim', action: 'create' };

async function runMigration(tx: Tx): Promise<void> {
  for (const statement of STATEMENTS) await tx.$executeRawUnsafe(statement);
}

describe('drop admin bulk upsert permission migration (static SQL)', () => {
  it('only deletes the one permission row', () => {
    expect(MIGRATION_SQL).toMatch(/DELETE FROM "Permission"/);
    expect(MIGRATION_SQL).toMatch(/"resource" = 'admin\.bulk-upsert'/);
    expect(MIGRATION_SQL).toMatch(/"action" = 'write'/);
    expect(MIGRATION_SQL).not.toMatch(/\b(INSERT|UPDATE|DROP|TRUNCATE)\b/);
  });
});

describe.skipIf(!connectionString)('drop admin bulk upsert permission migration (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function seed(tx: Tx) {
    const suffix = randomUUID();
    const permissions = await Promise.all(
      [RETIRED_KEY, OTHER_KEY].map((key) =>
        tx.permission.upsert({ where: { resource_action: key }, update: {}, create: key }),
      ),
    );
    const rolePermissions = { create: permissions.map((permission) => ({ permissionId: permission.id })) };
    const organization = await tx.organization.create({
      data: { name: `tenant-${suffix}`, tenantType: 'DemandCustomer' },
    });

    const tenantRole = await tx.organizationMemberRole.create({
      data: { name: 'Importer', slug: `importer-${suffix}`, organizationId: organization.id, rolePermissions },
    });
    const systemRole = await tx.organizationMemberRole.create({
      data: { name: 'System probe', slug: `system-${suffix}`, isSystem: true, organizationId: null, rolePermissions },
    });
    return { tenantRole, systemRole };
  }

  async function keysOf(tx: Tx, roleId: string): Promise<string[]> {
    const rows = await tx.rolePermission.findMany({
      where: { roleId },
      select: { permission: { select: { resource: true, action: true } } },
    });
    return rows.map(({ permission }) => `${permission.resource}:${permission.action}`).sort();
  }

  it('deletes the permission row and takes its role grants with it, and keeps the other key', async () => {
    await rolledBack(prisma, async (tx) => {
      const { tenantRole, systemRole } = await seed(tx);

      await runMigration(tx);

      expect(await tx.permission.findUnique({ where: { resource_action: RETIRED_KEY } })).toBeNull();
      expect(await tx.permission.findUnique({ where: { resource_action: OTHER_KEY } })).not.toBeNull();
      expect(await keysOf(tx, tenantRole.id)).toEqual(['admin.dcim:create']);
      expect(await keysOf(tx, systemRole.id)).toEqual(['admin.dcim:create']);
    });
  });

  it('is a no-op when run twice', async () => {
    await rolledBack(prisma, async (tx) => {
      const { tenantRole } = await seed(tx);
      await runMigration(tx);

      await runMigration(tx);

      expect(await keysOf(tx, tenantRole.id)).toEqual(['admin.dcim:create']);
    });
  });
});
