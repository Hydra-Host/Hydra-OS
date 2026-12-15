import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { rolledBack, type Tx } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261215100000_manufacturer_writes_operator_scope/migration.sql', import.meta.url),
  'utf8',
);
const STATEMENTS = MIGRATION_SQL.split(';')
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0);

const MANUFACTURER_KEYS = ['read', 'create', 'update', 'delete'].map((action) => ({
  resource: 'manufacturer',
  action,
}));
const OTHER_KEY = { resource: 'device', action: 'update' };

async function runMigration(tx: Tx): Promise<void> {
  for (const statement of STATEMENTS) await tx.$executeRawUnsafe(statement);
}

describe('manufacturer writes operator-scope migration (static SQL)', () => {
  it('only deletes role permission rows', () => {
    expect(MIGRATION_SQL).toMatch(/DELETE FROM "RolePermission"/);
    expect(MIGRATION_SQL).not.toMatch(/\b(INSERT|UPDATE|DROP|TRUNCATE)\b/);
    expect(MIGRATION_SQL).not.toMatch(/DELETE FROM "(Permission|OrganizationMemberRole|Organization)"/);
  });

  it('names the three manufacturer writes and spares the instance operator organization', () => {
    expect(MIGRATION_SQL).toMatch(/p\."resource" = 'manufacturer'/);
    expect(MIGRATION_SQL).toMatch(/p\."action" IN \('create', 'update', 'delete'\)/);
    expect(MIGRATION_SQL).toMatch(/o\."isInstanceOperator" = true/);
  });
});

describe.skipIf(!connectionString)('manufacturer writes operator-scope migration (shipped SQL)', () => {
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
      [...MANUFACTURER_KEYS, OTHER_KEY].map((key) =>
        tx.permission.upsert({ where: { resource_action: key }, update: {}, create: key }),
      ),
    );
    const rolePermissions = { create: permissions.map((permission) => ({ permissionId: permission.id })) };

    await tx.organization.updateMany({ where: { isInstanceOperator: true }, data: { isInstanceOperator: false } });
    const operatorOrg = await tx.organization.create({
      data: { name: `operator-${suffix}`, tenantType: 'SupplyCustomer', isInstanceOperator: true },
    });
    const tenantOrg = await tx.organization.create({
      data: { name: `tenant-${suffix}`, tenantType: 'DemandCustomer' },
    });

    const tenantRole = await tx.organizationMemberRole.create({
      data: { name: 'Admin clone', slug: `admin-clone-${suffix}`, organizationId: tenantOrg.id, rolePermissions },
    });
    const operatorRole = await tx.organizationMemberRole.create({
      data: { name: 'Catalog editor', slug: `catalog-${suffix}`, organizationId: operatorOrg.id, rolePermissions },
    });
    const systemRole = await tx.organizationMemberRole.create({
      data: { name: 'System probe', slug: `system-${suffix}`, isSystem: true, organizationId: null, rolePermissions },
    });
    return { tenantRole, operatorRole, systemRole };
  }

  async function keysOf(tx: Tx, roleId: string): Promise<string[]> {
    const rows = await tx.rolePermission.findMany({
      where: { roleId },
      select: { permission: { select: { resource: true, action: true } } },
    });
    return rows.map(({ permission }) => `${permission.resource}:${permission.action}`).sort();
  }

  it('strips the writes from tenant and system roles and keeps read and the other keys', async () => {
    await rolledBack(prisma, async (tx) => {
      const { tenantRole, systemRole } = await seed(tx);

      await runMigration(tx);

      expect(await keysOf(tx, tenantRole.id)).toEqual(['device:update', 'manufacturer:read']);
      expect(await keysOf(tx, systemRole.id)).toEqual(['device:update', 'manufacturer:read']);
    });
  });

  it('keeps the writes on a role of the instance operator organization', async () => {
    await rolledBack(prisma, async (tx) => {
      const { operatorRole } = await seed(tx);

      await runMigration(tx);

      expect(await keysOf(tx, operatorRole.id)).toEqual([
        'device:update',
        'manufacturer:create',
        'manufacturer:delete',
        'manufacturer:read',
        'manufacturer:update',
      ]);
    });
  });

  it('is idempotent when run twice', async () => {
    await rolledBack(prisma, async (tx) => {
      const { tenantRole, operatorRole } = await seed(tx);
      await runMigration(tx);
      const once = [await keysOf(tx, tenantRole.id), await keysOf(tx, operatorRole.id)];

      await runMigration(tx);

      expect([await keysOf(tx, tenantRole.id), await keysOf(tx, operatorRole.id)]).toEqual(once);
    });
  });
});
