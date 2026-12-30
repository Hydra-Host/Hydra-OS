import { createPrismaClient } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';

import {
  isOwnerCapable,
  operatorScopeKeys,
  permissionKey,
  RbacResolverService,
  RbacService,
  tenantScopeCatalog,
  type PermissionDefinition,
  type RbacConfig,
} from '../rbac';

const CATALOG: PermissionDefinition[] = [
  { resource: 'device', action: 'read', description: 'View devices', audit: 'read-only' },
  { resource: 'device', action: 'update', description: 'Update devices', audit: 'mutating', scope: 'tenant' },
  { resource: 'member', action: 'read', description: 'View members', audit: 'read-only' },
  { resource: 'probe', action: 'operate', description: 'Operate the probe', audit: 'mutating', scope: 'operator' },
];
const CONFIG: RbacConfig = { permissions: CATALOG, systemRoles: [] };
const TENANT_KEYS = ['device:read', 'device:update', 'member:read'];
const EVERY_KEY = [...TENANT_KEYS, 'probe:operate'];

const keysOf = (permissions: readonly { resource: string; action: string }[]) =>
  permissions.map(({ resource, action }) => permissionKey(resource, action));

function prismaWithRoleKeys(keys: readonly string[], role: { archivedAt: Date | null } = { archivedAt: null }) {
  const prisma = createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });
  Object.defineProperty(prisma, 'rolePermission', {
    value: {
      findMany: async (args: { where: { role: { archivedAt: null } } }) =>
        args.where.role.archivedAt === null && role.archivedAt !== null
          ? []
          : keys.map((key) => {
              const [resource, action] = key.split(':');
              return { permission: { resource, action } };
            }),
    },
  });
  return prisma;
}

const prismaWithEveryKey = () => prismaWithRoleKeys(EVERY_KEY);

describe('tenant view of a permission catalog', () => {
  it('lists the tenant view without operator-scope keys', () => {
    expect(keysOf(tenantScopeCatalog(CATALOG))).toEqual(TENANT_KEYS);
    expect(operatorScopeKeys(CATALOG)).toEqual(new Set(['probe:operate']));
  });

  it('calls a holder of every tenant key owner-capable when it lacks the operator key', () => {
    expect(isOwnerCapable(CATALOG, TENANT_KEYS)).toBe(true);
  });

  it('does not call a catalog of only operator keys owner-capable', () => {
    const operatorOnly = CATALOG.filter((permission) => permission.scope === 'operator');

    expect(isOwnerCapable(operatorOnly, ['probe:operate'])).toBe(false);
  });
});

describe('RbacResolverService permission audience', () => {
  it('drops operator-scope keys from the resolved set by default', async () => {
    const resolver = new RbacResolverService(prismaWithEveryKey(), CONFIG);

    await expect(resolver.resolveEffectivePermissions('role-1')).resolves.toEqual(new Set(TENANT_KEYS));
  });

  it('keeps operator-scope keys when the caller states the operator audience', async () => {
    const resolver = new RbacResolverService(prismaWithEveryKey(), CONFIG);

    await expect(resolver.resolveEffectivePermissions('role-1', { operatorAudience: true })).resolves.toEqual(
      new Set(EVERY_KEY),
    );
  });
});

describe('RbacResolverService transaction client', () => {
  it('reads the role rows through the given transaction client and not the pool', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys([]), CONFIG);
    const findMany = vi.fn().mockResolvedValue([{ permission: { resource: 'member', action: 'read' } }]);
    const tx = { rolePermission: { findMany } };

    await expect(resolver.resolveEffectivePermissions('role-1', undefined, tx as never)).resolves.toEqual(
      new Set(['member:read']),
    );
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});

describe('RbacResolverService owner-capable role in the operator audience', () => {
  const NOT_OWNER_CAPABLE = ['device:read', 'member:read'];

  it('adds the operator-scope key to an owner-capable role that has no row for it', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys(TENANT_KEYS), CONFIG);

    await expect(resolver.resolveEffectivePermissions('role-1', { operatorAudience: true })).resolves.toEqual(
      new Set(EVERY_KEY),
    );
  });

  it('adds every operator-scope key of the catalog, also one that a later plugin declares', async () => {
    const later: PermissionDefinition = {
      resource: 'later-plugin',
      action: 'operate',
      description: 'Operate the later plugin',
      audit: 'mutating',
      scope: 'operator',
    };
    const resolver = new RbacResolverService(prismaWithRoleKeys(TENANT_KEYS), {
      permissions: [...CATALOG, later],
      systemRoles: [],
    });

    await expect(resolver.resolveEffectivePermissions('role-1', { operatorAudience: true })).resolves.toEqual(
      new Set([...EVERY_KEY, 'later-plugin:operate']),
    );
  });

  it('gives the same owner-capable role no operator-scope key outside the operator audience', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys(TENANT_KEYS), CONFIG);

    await expect(resolver.resolveEffectivePermissions('role-1')).resolves.toEqual(new Set(TENANT_KEYS));
    await expect(resolver.resolveEffectivePermissions('role-1', { operatorAudience: false })).resolves.toEqual(
      new Set(TENANT_KEYS),
    );
  });

  it('adds no operator-scope key to a role that is not owner-capable', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys(NOT_OWNER_CAPABLE), CONFIG);

    await expect(resolver.resolveEffectivePermissions('role-1', { operatorAudience: true })).resolves.toEqual(
      new Set(NOT_OWNER_CAPABLE),
    );
  });

  it('keeps an operator-scope key that a role which is not owner-capable holds as a row', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys([...NOT_OWNER_CAPABLE, 'probe:operate']), CONFIG);

    await expect(resolver.resolveEffectivePermissions('role-1', { operatorAudience: true })).resolves.toEqual(
      new Set([...NOT_OWNER_CAPABLE, 'probe:operate']),
    );
    await expect(resolver.resolveEffectivePermissions('role-1')).resolves.toEqual(new Set(NOT_OWNER_CAPABLE));
  });

  it('resolves a role with no rows to the empty set in the operator audience', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys([]), CONFIG);

    await expect(resolver.resolveEffectivePermissions('role-1', { operatorAudience: true })).resolves.toEqual(
      new Set(),
    );
  });

  it('does not change which role is owner-capable', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys(TENANT_KEYS), CONFIG);
    const resolved = await resolver.resolveEffectivePermissions('role-1', { operatorAudience: true });

    expect(isOwnerCapable(CATALOG, resolved)).toBe(true);
    expect(isOwnerCapable(CATALOG, ['device:read', 'probe:operate'])).toBe(false);
  });
});

describe('RbacResolverService holdsOperatorScope', () => {
  const NOT_OWNER_CAPABLE = ['device:read', 'member:read'];

  it('is true for a role that holds an operator-scope key and is not owner-capable', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys([...NOT_OWNER_CAPABLE, 'probe:operate']), CONFIG);

    await expect(resolver.holdsOperatorScope('role-1')).resolves.toBe(true);
  });

  it('is true for an owner-capable role that has no operator-scope row', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys(TENANT_KEYS), CONFIG);

    await expect(resolver.holdsOperatorScope('role-1')).resolves.toBe(true);
  });

  it('is false for a role that holds only some tenant keys', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys(NOT_OWNER_CAPABLE), CONFIG);

    await expect(resolver.holdsOperatorScope('role-1')).resolves.toBe(false);
  });

  it('is false for a role with no rows, which is also what a missing role reads as', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys([]), CONFIG);

    await expect(resolver.holdsOperatorScope('role-1')).resolves.toBe(false);
  });

  it('is false for an archived role that still has operator-scope rows', async () => {
    const archived = { archivedAt: new Date('2026-11-01T00:00:00Z') };
    const resolver = new RbacResolverService(prismaWithRoleKeys([...EVERY_KEY], archived), CONFIG);

    await expect(resolver.holdsOperatorScope('role-1')).resolves.toBe(false);
    await expect(resolver.resolveEffectivePermissions('role-1', { operatorAudience: true })).resolves.toEqual(
      new Set(),
    );
  });

  it('does not read a key that the catalog does not list as operator scope', async () => {
    const resolver = new RbacResolverService(prismaWithRoleKeys([...NOT_OWNER_CAPABLE, 'unknown:operate']), CONFIG);

    await expect(resolver.holdsOperatorScope('role-1')).resolves.toBe(false);
  });
});

describe('RbacService permission picker audience', () => {
  it('hides operator-scope keys from the permission picker by default', () => {
    const service = new RbacService(prismaWithEveryKey(), CONFIG);

    expect(keysOf(service.listAllPermissions())).toEqual(TENANT_KEYS);
  });

  it('shows operator-scope keys in the picker for the operator audience', () => {
    const service = new RbacService(prismaWithEveryKey(), CONFIG);

    expect(keysOf(service.listAllPermissions({ operatorAudience: true }))).toEqual(EVERY_KEY);
  });
});
