import { isOwnerCapable, operatorScopeKeys, tenantScopeCatalog } from '@repo/auth/rbac';
import { createPrismaClient, type PrismaClient } from '@repo/database';
import { HUB_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from 'src/permissions/permissions.constants';
import { seedPermissions } from 'src/scripts/rbac/permissions';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedPermissionRows } from './seed-permission-rows';

const connectionString = process.env.DATABASE_URL;

function permissionKey(resource: string, action: string): string {
  return `${resource}:${action}`;
}

const catalogKeys = HUB_APP_PERMISSIONS.map((permission) => permissionKey(permission.resource, permission.action));
const tenantCatalogKeys = tenantScopeCatalog(HUB_APP_PERMISSIONS).map((permission) =>
  permissionKey(permission.resource, permission.action),
);

async function loadSystemRolePermissionKeys(prisma: PrismaClient, slug: string): Promise<string[]> {
  const rows = await prisma.rolePermission.findMany({
    where: { role: { slug, isSystem: true, organizationId: null, archivedAt: null } },
    select: { permission: { select: { resource: true, action: true } } },
  });
  return rows.map((row) => permissionKey(row.permission.resource, row.permission.action));
}

function tenantKeysPersistedButUnheld(persisted: Set<string>, held: Set<string>): string[] {
  return tenantCatalogKeys.filter((key) => persisted.has(key) && !held.has(key));
}

describe('system role permission definitions', () => {
  const permissionsBySlug = new Map(MAIN_APP_SYSTEM_ROLES.map((role) => [role.slug, new Set(role.permissions)]));

  it.each(['organization:delete', 'organization:manage-owners', 'organization:manage-identity-provider'])(
    'grants %s to the owner system role only',
    (key) => {
      expect(permissionsBySlug.get('owner')?.has(key)).toBe(true);
      expect(permissionsBySlug.get('admin')?.has(key)).toBe(false);
      expect(permissionsBySlug.get('member')?.has(key)).toBe(false);
    },
  );

  it('grants organization:configure-sso to the owner and admin system roles, not member', () => {
    expect(permissionsBySlug.get('owner')?.has('organization:configure-sso')).toBe(true);
    expect(permissionsBySlug.get('admin')?.has('organization:configure-sso')).toBe(true);
    expect(permissionsBySlug.get('member')?.has('organization:configure-sso')).toBe(false);
  });
});

describe.skipIf(!connectionString)('owner system role capability (integration, live DB)', () => {
  let prisma: PrismaClient;
  let ownerPermissions: string[];
  let adminPermissions: string[];
  let persistedKeys: Set<string>;

  beforeAll(async () => {
    prisma = createPrismaClient({ connectionString: connectionString! });
    await seedPermissionRows(prisma, HUB_APP_PERMISSIONS);
    await seedPermissions(prisma);

    ownerPermissions = await loadSystemRolePermissionKeys(prisma, 'owner');
    adminPermissions = await loadSystemRolePermissionKeys(prisma, 'admin');

    const persisted = await prisma.permission.findMany({ select: { resource: true, action: true } });
    persistedKeys = new Set(persisted.map((row) => permissionKey(row.resource, row.action)));
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('persists the whole catalog, so the capability assertions cannot pass on a near-empty table', () => {
    const unpersisted = catalogKeys.filter((key) => !persistedKeys.has(key));

    expect(unpersisted).toEqual([]);
    expect(catalogKeys.length).toBeGreaterThan(0);
  });

  it('holds every tenant-scope catalog permission the database persists', () => {
    const held = new Set(ownerPermissions);

    expect(tenantKeysPersistedButUnheld(persistedKeys, held)).toEqual([]);
  });

  it('persists no operator-scope key on any system role', async () => {
    const operatorKeys = operatorScopeKeys(HUB_APP_PERMISSIONS);
    const rows = await prisma.rolePermission.findMany({
      where: { role: { isSystem: true } },
      select: { role: { select: { slug: true } }, permission: { select: { resource: true, action: true } } },
    });
    const held = rows
      .map((row) => ({ slug: row.role.slug, key: permissionKey(row.permission.resource, row.permission.action) }))
      .filter(({ key }) => operatorKeys.has(key));

    expect(rows.length).toBeGreaterThan(0);
    expect(held).toEqual([]);
  });

  it('is owner-capable across the persisted catalog', () => {
    const persistedCatalog = HUB_APP_PERMISSIONS.filter((permission) =>
      persistedKeys.has(permissionKey(permission.resource, permission.action)),
    );

    expect(persistedCatalog.length).toBeGreaterThan(0);
    expect(isOwnerCapable(persistedCatalog, ownerPermissions)).toBe(true);
  });

  it('persists the admin system role exactly as the catalog defines it', () => {
    const defined = MAIN_APP_SYSTEM_ROLES.find((role) => role.slug === 'admin')?.permissions ?? [];

    expect(defined.length).toBeGreaterThan(0);
    expect([...adminPermissions].sort()).toEqual([...defined].sort());
  });

  it('flags a single withheld permission, so a clean result is a real one', () => {
    const withheld = new Set(ownerPermissions);
    const dropped = catalogKeys.find((key) => withheld.has(key))!;
    withheld.delete(dropped);

    expect(tenantKeysPersistedButUnheld(persistedKeys, withheld)).toEqual([dropped]);
    expect(isOwnerCapable(HUB_APP_PERMISSIONS, withheld)).toBe(false);
  });
});
