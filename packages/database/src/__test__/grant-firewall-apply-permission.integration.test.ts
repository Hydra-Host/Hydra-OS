import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { rolledBack, type Tx } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261206100200_grant_firewall_apply_permission/migration.sql', import.meta.url),
  'utf8',
);
// Strip comment lines first: they contain no semicolons, but the statements must not start with `--`.
const STATEMENTS = MIGRATION_SQL.split('\n')
  .filter((line) => !line.trimStart().startsWith('--'))
  .join('\n')
  .split(';')
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0);

const FIREWALL_APPLY = { resource: 'admin.firewall', action: 'apply' };
const MANAGE_OWNERS = { resource: 'organization', action: 'manage-owners' };
// Must equal the description in the migration SQL. The permission seed rewrites it to the admin catalog wording,
// and the permissions spec now pins only the resource and action.
const FIREWALL_APPLY_DESCRIPTION = 'Apply the hub firewall plan to a connected zone controller over the agent channel';

async function runMigration(tx: Tx): Promise<void> {
  for (const statement of STATEMENTS) await tx.$executeRawUnsafe(statement);
}

describe('firewall apply permission grant migration (static SQL)', () => {
  it('only inserts, and every insert is conflict-safe', () => {
    expect(STATEMENTS).toHaveLength(3);
    for (const statement of STATEMENTS) {
      expect(statement).toMatch(/^INSERT INTO/);
      expect(statement).toMatch(/ON CONFLICT .* DO NOTHING$/s);
    }
    expect(MIGRATION_SQL).not.toMatch(/\b(DELETE|UPDATE|DROP|TRUNCATE)\b/i);
  });

  it('skips archived and system roles in both grants', () => {
    const grants = STATEMENTS.filter((statement) => statement.includes('INTO "RolePermission"'));
    expect(grants).toHaveLength(2);
    for (const grant of grants) {
      expect(grant).toMatch(/r\."archivedAt" IS NULL/);
      expect(grant).toMatch(/r\."isSystem" = false/);
    }
  });

  it('names Hydra Owner by organization:manage-owners and Hydra Admin by slug', () => {
    expect(MIGRATION_SQL).toMatch(/mo\."resource" = 'organization' AND mo\."action" = 'manage-owners'/);
    expect(MIGRATION_SQL).toMatch(/r\."slug" = 'hydra-admin'/);
  });

  it('requires the active system hydra-pending marker in the same organization for both grants', () => {
    const grants = STATEMENTS.filter((statement) => statement.includes('INTO "RolePermission"'));
    expect(grants).toHaveLength(2);
    for (const grant of grants) {
      expect(grant).toMatch(/EXISTS \(\s*SELECT 1\s*FROM "OrganizationMemberRole" pending/);
      expect(grant).toMatch(/pending\."organizationId" = r\."organizationId"/);
      expect(grant).toMatch(/pending\."slug" = 'hydra-pending'/);
      expect(grant).toMatch(/pending\."isSystem" = true/);
      expect(grant).toMatch(/pending\."archivedAt" IS NULL/);
    }
  });
});

describe.skipIf(!connectionString)('firewall apply permission grant migration (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function seedRoles(tx: Tx) {
    const suffix = randomUUID();
    const manageOwners = await tx.permission.upsert({
      where: { resource_action: MANAGE_OWNERS },
      update: {},
      create: MANAGE_OWNERS,
    });
    // A non-empty role the seed would refuse to top up: the migration is the only path that reaches it.
    const readKey = await tx.permission.upsert({
      where: { resource_action: { resource: 'admin.firewall', action: 'read' } },
      update: {},
      create: { resource: 'admin.firewall', action: 'read' },
    });

    // The Hydra org: the seed makes its system hydra-pending role, which marks it.
    const hydraOrg = await tx.organization.create({
      data: { name: `firewall-apply-grant-hydra-${suffix}`, tenantType: 'DemandCustomer' },
    });
    await tx.organizationMemberRole.create({
      data: { name: 'Pending approval', slug: 'hydra-pending', isSystem: true, organizationId: hydraOrg.id },
    });
    const hydraOwner = await tx.organizationMemberRole.create({
      data: {
        name: 'Hydra Owner',
        slug: 'hydra-owner',
        organizationId: hydraOrg.id,
        rolePermissions: { create: [{ permissionId: manageOwners.id }, { permissionId: readKey.id }] },
      },
    });
    const hydraAdmin = await tx.organizationMemberRole.create({
      data: {
        name: 'Hydra Admin',
        slug: 'hydra-admin',
        organizationId: hydraOrg.id,
        rolePermissions: { create: { permissionId: readKey.id } },
      },
    });
    const hydraSupport = await tx.organizationMemberRole.create({
      data: {
        name: 'Hydra Support',
        slug: 'hydra-support',
        organizationId: hydraOrg.id,
        rolePermissions: { create: { permissionId: readKey.id } },
      },
    });
    const archivedOwner = await tx.organizationMemberRole.create({
      data: {
        name: 'Archived owner clone',
        slug: `archived-owner-${suffix}`,
        organizationId: hydraOrg.id,
        archivedAt: new Date(),
        rolePermissions: { create: { permissionId: manageOwners.id } },
      },
    });

    const archivedAdminOrg = await tx.organization.create({
      data: { name: `firewall-apply-grant-archived-${suffix}`, tenantType: 'DemandCustomer' },
    });
    await tx.organizationMemberRole.create({
      data: { name: 'Pending approval', slug: 'hydra-pending', isSystem: true, organizationId: archivedAdminOrg.id },
    });
    const archivedAdmin = await tx.organizationMemberRole.create({
      data: {
        name: 'Archived Hydra Admin',
        slug: 'hydra-admin',
        organizationId: archivedAdminOrg.id,
        archivedAt: new Date(),
      },
    });

    // A customer org has no system hydra-pending role (only a forged non-system one), so none of its roles may get an admin key.
    const customerOrg = await tx.organization.create({
      data: { name: `firewall-apply-grant-customer-${suffix}`, tenantType: 'DemandCustomer' },
    });
    const customerOwnerClone = await tx.organizationMemberRole.create({
      data: {
        name: 'Customer owner clone',
        slug: `owner-clone-${suffix}`,
        organizationId: customerOrg.id,
        rolePermissions: { create: { permissionId: manageOwners.id } },
      },
    });
    const customerHydraAdmin = await tx.organizationMemberRole.create({
      data: {
        name: 'Customer Hydra Admin',
        slug: 'hydra-admin',
        organizationId: customerOrg.id,
        rolePermissions: { create: { permissionId: readKey.id } },
      },
    });
    // A customer can make a role slugged hydra-pending; only the system flag makes it a real marker.
    await tx.organizationMemberRole.create({
      data: { name: 'Forged pending', slug: 'hydra-pending', isSystem: false, organizationId: customerOrg.id },
    });

    // An archived marker no longer vouches for its organization.
    const archivedMarkerOrg = await tx.organization.create({
      data: { name: `firewall-apply-grant-archived-marker-${suffix}`, tenantType: 'DemandCustomer' },
    });
    await tx.organizationMemberRole.create({
      data: {
        name: 'Pending approval',
        slug: 'hydra-pending',
        isSystem: true,
        archivedAt: new Date(),
        organizationId: archivedMarkerOrg.id,
      },
    });
    const archivedMarkerOwner = await tx.organizationMemberRole.create({
      data: {
        name: 'Owner behind archived marker',
        slug: 'hydra-owner',
        organizationId: archivedMarkerOrg.id,
        rolePermissions: { create: { permissionId: manageOwners.id } },
      },
    });
    const archivedMarkerAdmin = await tx.organizationMemberRole.create({
      data: { name: 'Hydra Admin behind archived marker', slug: 'hydra-admin', organizationId: archivedMarkerOrg.id },
    });

    return {
      seededOrgIds: [hydraOrg.id, archivedAdminOrg.id, customerOrg.id, archivedMarkerOrg.id],
      hydraOwner,
      hydraAdmin,
      hydraSupport,
      archivedOwner,
      archivedAdmin,
      customerOwnerClone,
      customerHydraAdmin,
      archivedMarkerOwner,
      archivedMarkerAdmin,
    };
  }

  async function holdsFirewallApply(tx: Tx, roleId: string): Promise<boolean> {
    const count = await tx.rolePermission.count({ where: { roleId, permission: FIREWALL_APPLY } });
    return count > 0;
  }

  async function holders(tx: Tx, organizationIds?: string[]): Promise<string[]> {
    const rows = await tx.rolePermission.findMany({
      where: {
        permission: FIREWALL_APPLY,
        ...(organizationIds ? { role: { organizationId: { in: organizationIds } } } : {}),
      },
      select: { roleId: true },
    });
    return rows.map((row) => row.roleId).sort();
  }

  // Database-wide guarantee: whatever else is in the database (a real Hydra seed included), every holder of the key
  // is a live org role vouched for by an active system hydra-pending role, and is Hydra Owner or Hydra Admin.
  async function expectEveryHolderIsLegitimate(tx: Tx): Promise<void> {
    const rows = await tx.rolePermission.findMany({
      where: { permission: FIREWALL_APPLY },
      select: {
        role: {
          select: {
            id: true,
            slug: true,
            isSystem: true,
            archivedAt: true,
            organizationId: true,
            rolePermissions: { select: { permission: { select: { resource: true, action: true } } } },
          },
        },
      },
    });
    for (const { role } of rows) {
      expect(role.isSystem, `role ${role.id} is a system role`).toBe(false);
      expect(role.archivedAt, `role ${role.id} is archived`).toBeNull();
      expect(role.organizationId, `role ${role.id} has no organization`).not.toBeNull();
      const marker = await tx.organizationMemberRole.count({
        where: { organizationId: role.organizationId, slug: 'hydra-pending', isSystem: true, archivedAt: null },
      });
      expect(marker, `role ${role.id} org has no active system hydra-pending role`).toBeGreaterThan(0);
      const managesOwners = role.rolePermissions.some(
        ({ permission }) =>
          permission.resource === MANAGE_OWNERS.resource && permission.action === MANAGE_OWNERS.action,
      );
      expect(
        managesOwners || role.slug === 'hydra-admin',
        `role ${role.id} is neither an owner role nor hydra-admin`,
      ).toBe(true);
    }
  }

  it('grants the key to an existing Hydra Owner and Hydra Admin in the marked Hydra org, and to no other role', async () => {
    await rolledBack(prisma, async (tx) => {
      await tx.permission.deleteMany({ where: FIREWALL_APPLY });
      const { seededOrgIds, hydraOwner, hydraAdmin, hydraSupport, archivedOwner, archivedAdmin } = await seedRoles(tx);

      await runMigration(tx);

      expect(await holdsFirewallApply(tx, hydraOwner.id)).toBe(true);
      expect(await holdsFirewallApply(tx, hydraAdmin.id)).toBe(true);
      expect(await holdsFirewallApply(tx, hydraSupport.id)).toBe(false);
      expect(await holdsFirewallApply(tx, archivedOwner.id)).toBe(false);
      expect(await holdsFirewallApply(tx, archivedAdmin.id)).toBe(false);

      // Within the seeded orgs, only the two expected Hydra-org roles hold the key.
      expect(await holders(tx, seededOrgIds)).toEqual([hydraOwner.id, hydraAdmin.id].sort());
      // Roles in other orgs (a real Hydra seed) may hold it too, but only legitimately.
      await expectEveryHolderIsLegitimate(tx);
    });
  });

  it('does not grant the key to customer-org roles, even an owner clone or a role slugged hydra-admin', async () => {
    await rolledBack(prisma, async (tx) => {
      await tx.permission.deleteMany({ where: FIREWALL_APPLY });
      const { customerOwnerClone, customerHydraAdmin } = await seedRoles(tx);

      await runMigration(tx);

      expect(await holdsFirewallApply(tx, customerOwnerClone.id)).toBe(false);
      expect(await holdsFirewallApply(tx, customerHydraAdmin.id)).toBe(false);
    });
  });

  it('does not grant the key when the hydra-pending marker is archived', async () => {
    await rolledBack(prisma, async (tx) => {
      await tx.permission.deleteMany({ where: FIREWALL_APPLY });
      const { archivedMarkerOwner, archivedMarkerAdmin } = await seedRoles(tx);

      await runMigration(tx);

      expect(await holdsFirewallApply(tx, archivedMarkerOwner.id)).toBe(false);
      expect(await holdsFirewallApply(tx, archivedMarkerAdmin.id)).toBe(false);
    });
  });

  it('inserts the Permission row with the description the permission seed writes', async () => {
    await rolledBack(prisma, async (tx) => {
      await tx.permission.deleteMany({ where: FIREWALL_APPLY });

      await runMigration(tx);

      const rows = await tx.permission.findMany({ where: FIREWALL_APPLY });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.description).toBe(FIREWALL_APPLY_DESCRIPTION);
    });
  });

  it('leaves an existing Permission row untouched', async () => {
    await rolledBack(prisma, async (tx) => {
      await tx.permission.deleteMany({ where: FIREWALL_APPLY });
      const existing = await tx.permission.create({ data: { ...FIREWALL_APPLY, description: 'edited' } });

      await runMigration(tx);

      const rows = await tx.permission.findMany({ where: FIREWALL_APPLY });
      expect(rows).toEqual([existing]);
    });
  });

  it('is idempotent when run twice', async () => {
    await rolledBack(prisma, async (tx) => {
      await seedRoles(tx);
      await runMigration(tx);
      const once = await holders(tx);
      expect(once.length).toBeGreaterThanOrEqual(2);

      await runMigration(tx);

      expect(await holders(tx)).toEqual(once);
    });
  });
});
