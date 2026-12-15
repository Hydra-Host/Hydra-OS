// Proves the shipped purge-orphan-role-permissions migration removes dangling rows and restores CASCADE FKs.
// DB cases run inside a rolled-back transaction and skip without DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { rolledBack, type Tx } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261209140000_purge_orphan_role_permissions/migration.sql', import.meta.url),
  'utf8',
);

const DROP_ROLE_PERMISSION_FKS = `
  ALTER TABLE "RolePermission" DROP CONSTRAINT IF EXISTS "RolePermission_permissionId_fkey";
  ALTER TABLE "RolePermission" DROP CONSTRAINT IF EXISTS "RolePermission_roleId_fkey";
`;

async function constraintDefs(tx: Tx, names: string[]): Promise<Record<string, string>> {
  const rows = await tx.$queryRawUnsafe<Array<{ conname: string; def: string }>>(
    `SELECT conname, pg_get_constraintdef(oid) AS def
     FROM pg_constraint
     WHERE conname = ANY($1::text[])`,
    names,
  );
  return Object.fromEntries(rows.map((row) => [row.conname, row.def]));
}

describe.skipIf(!connectionString)('purge orphan role permissions migration (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('deletes permissionId and roleId orphans, restores CASCADE FKs, and cascades permission deletes', async () => {
    let validId = '';

    await rolledBack(prisma, async (tx) => {
      const suffix = randomUUID();
      const organization = await tx.organization.create({
        data: { name: `purge-rp-${suffix}`, tenantType: 'DemandCustomer' },
      });
      const role = await tx.organizationMemberRole.create({
        data: {
          name: `role-${suffix}`,
          slug: `role-${suffix}`,
          organizationId: organization.id,
        },
      });
      const permission = await tx.permission.create({
        data: { resource: `purge-rp-${suffix}`, action: 'access' },
      });
      const valid = await tx.rolePermission.create({
        data: { roleId: role.id, permissionId: permission.id },
      });
      validId = valid.id;

      await tx.$executeRawUnsafe(DROP_ROLE_PERMISSION_FKS);

      const badPermissionRowId = randomUUID();
      const badRoleRowId = randomUUID();
      await tx.$executeRawUnsafe(
        `INSERT INTO "RolePermission" ("id", "roleId", "permissionId") VALUES ($1, $2, $3)`,
        badPermissionRowId,
        role.id,
        randomUUID(),
      );
      await tx.$executeRawUnsafe(
        `INSERT INTO "RolePermission" ("id", "roleId", "permissionId") VALUES ($1, $2, $3)`,
        badRoleRowId,
        randomUUID(),
        permission.id,
      );

      await tx.$executeRawUnsafe(MIGRATION_SQL);

      const remaining = await tx.rolePermission.findMany({
        where: { id: { in: [validId, badPermissionRowId, badRoleRowId] } },
        select: { id: true },
        orderBy: { id: 'asc' },
      });
      expect(remaining.map((row) => row.id)).toEqual([validId]);

      const defs = await constraintDefs(tx, [
        'RolePermission_permissionId_fkey',
        'RolePermission_roleId_fkey',
      ]);
      expect(defs['RolePermission_permissionId_fkey']).toMatch(/ON DELETE CASCADE/i);
      expect(defs['RolePermission_roleId_fkey']).toMatch(/ON DELETE CASCADE/i);

      await tx.permission.delete({ where: { id: permission.id } });
      const afterDelete = await tx.rolePermission.findUnique({ where: { id: validId } });
      expect(afterDelete).toBeNull();
    });
  });
});