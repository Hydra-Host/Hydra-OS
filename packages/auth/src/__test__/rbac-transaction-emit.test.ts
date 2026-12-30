import { BadRequestException } from '@nestjs/common';
import type { PrismaClient } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';
import { RbacService } from '../rbac/rbac.service';
import { ownerManagementLockKey, type RbacConfig } from '../rbac/types';

const ORG = 'org-1';
const asPrisma = (mock: object) => mock as unknown as PrismaClient;

const catalog: RbacConfig = {
  permissions: [
    { resource: 'device', action: 'read', description: '', audit: 'read-only' },
    { resource: 'device', action: 'write', description: '', audit: 'mutating' },
  ],
  systemRoles: [],
};

const FULL_CATALOG = new Set(['device:read', 'device:write']);
const ACTOR = { userId: 'u-actor', permissions: FULL_CATALOG };

const grantsFor = (keys: string[]) =>
  keys.map((key) => {
    const [resource, action] = key.split(':');
    return { permissionId: `p-${action}`, permission: { resource, action } };
  });

function roleFixture(id: string, keys: string[], overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `role-${id}`,
    slug: `slug-${id}`,
    description: null,
    archivedAt: null,
    isSystem: false,
    organizationId: ORG,
    rolePermissions: grantsFor(keys),
    _count: { members: 0, invitations: 0, ssoProviderDefaults: 0 },
    ...overrides,
  };
}

const lockKeys = (tx: { $executeRaw: { mock: { calls: unknown[][] } } }): unknown[] =>
  tx.$executeRaw.mock.calls.map((call) => call[1]);

function buildHarness(options: { existingSlug?: object | null } = {}) {
  const ownerRole = roleFixture('r-owner', ['device:read', 'device:write']);
  const plainRole = roleFixture('r-plain', ['device:read']);
  const member = {
    id: 'm-1',
    userId: 'u-1',
    organizationId: ORG,
    deletedAt: null,
    assignedRole: plainRole,
    assignedRoleId: 'r-plain',
    user: { banned: false, banExpires: null },
  };

  const byId = (args: { where?: { id?: string; slug_organizationId?: unknown } }) => {
    if (args.where?.slug_organizationId !== undefined) return options.existingSlug ?? null;
    return args.where?.id === 'r-owner' ? ownerRole : plainRole;
  };

  const tx = {
    $executeRaw: vi.fn(),
    organizationMemberRole: {
      findUnique: vi.fn(byId),
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([ownerRole, plainRole]),
      update: vi.fn().mockResolvedValue(plainRole),
      create: vi.fn().mockResolvedValue(plainRole),
      count: vi.fn().mockResolvedValue(0),
    },
    member: {
      findUnique: vi.fn().mockResolvedValue(member),
      findMany: vi.fn().mockResolvedValue([member, { ...member, id: 'm-2' }]),
      update: vi.fn().mockResolvedValue(member),
      count: vi.fn().mockResolvedValue(2),
    },
    rolePermission: {
      findMany: vi.fn().mockResolvedValue([]),
      deleteMany: vi.fn(),
      createMany: vi.fn(),
    },
  };

  const $transaction = vi.fn(async (cb: (client: unknown) => Promise<unknown>) => cb(tx));
  const prisma = asPrisma({
    organizationMemberRole: {
      findUnique: vi.fn(byId),
      findMany: vi.fn().mockResolvedValue([ownerRole, plainRole]),
      count: vi.fn().mockResolvedValue(0),
    },
    permission: {
      findMany: vi.fn().mockResolvedValue([
        { id: 'p-read', resource: 'device', action: 'read' },
        { id: 'p-write', resource: 'device', action: 'write' },
      ]),
    },
    $transaction,
  });

  return { service: new RbacService(prisma, catalog), tx };
}

describe('RbacService transaction-local emit', () => {
  it('invokes emit with the client the role-update mutation used and the role as it stood before', async () => {
    const { service, tx } = buildHarness();
    const emit = vi.fn().mockResolvedValue(undefined);

    await service.updateRolePermissionsAndMetadata('r-plain', ORG, { permissions: ['device:read'] }, ACTOR, emit);

    expect(emit).toHaveBeenCalledWith(tx, { name: 'role-r-plain', description: null });
  });

  it('propagates a failing role-update emit so the enclosing transaction rolls back', async () => {
    const { service } = buildHarness();
    const emit = vi.fn().mockRejectedValue(new Error('event write failed'));

    await expect(
      service.updateRolePermissionsAndMetadata('r-plain', ORG, { permissions: ['device:read'] }, ACTOR, emit),
    ).rejects.toThrow('event write failed');
  });

  it('runs the role-update emit after the grant replacement and the role write', async () => {
    const { service, tx } = buildHarness();
    const order: string[] = [];
    tx.rolePermission.createMany.mockImplementation(async () => {
      order.push('grants');
    });
    tx.organizationMemberRole.update.mockImplementation(async () => {
      order.push('role');
      return roleFixture('r-plain', ['device:read']);
    });
    const emit = vi.fn().mockImplementation(async () => {
      order.push('emit');
    });

    await service.updateRolePermissionsAndMetadata('r-plain', ORG, { permissions: ['device:read'] }, ACTOR, emit);

    expect(order).toEqual(['grants', 'role', 'emit']);
  });

  it('invokes emit with the client the owner-lock mutation used', async () => {
    const { service, tx } = buildHarness();
    const emit = vi.fn().mockResolvedValue(undefined);

    await service.archiveCustomRole('r-plain', ORG, FULL_CATALOG, emit);

    expect(emit).toHaveBeenCalledWith(tx);
  });

  it('invokes emit with the client the capacity-lock create used', async () => {
    const { service, tx } = buildHarness({ existingSlug: null });
    const emit = vi.fn().mockResolvedValue(undefined);

    await service.createCustomRole(ORG, { name: 'New', slug: 'new', permissions: ['device:read'] }, FULL_CATALOG, emit);

    expect(emit).toHaveBeenCalledWith(tx);
  });

  it('rejects a create whose name is in use, under the catalog lock and before the insert', async () => {
    const { service, tx } = buildHarness({ existingSlug: null });
    tx.organizationMemberRole.findFirst.mockResolvedValueOnce({ id: 'other' });

    await expect(
      service.createCustomRole(ORG, { name: 'Taken', slug: 'new', permissions: ['device:read'] }, FULL_CATALOG),
    ).rejects.toThrow(new BadRequestException('Role name "Taken" is already in use'));

    expect(tx.organizationMemberRole.findFirst).toHaveBeenCalledWith({
      where: {
        archivedAt: null,
        OR: [{ organizationId: ORG }, { isSystem: true, organizationId: null }],
        name: { equals: 'Taken', mode: 'insensitive' },
      },
      select: { id: true },
    });
    expect(lockKeys(tx)).toEqual([`custom_role_create:${ORG}`]);
    expect(tx.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      tx.organizationMemberRole.findFirst.mock.invocationCallOrder[0] ?? 0,
    );
    expect(tx.organizationMemberRole.create).not.toHaveBeenCalled();
  });

  it('takes the catalog lock after the owner lock when an update changes the name', async () => {
    const { service, tx } = buildHarness();

    await service.updateRolePermissionsAndMetadata('r-plain', ORG, { name: 'Renamed' }, ACTOR);

    expect(lockKeys(tx)).toEqual([ownerManagementLockKey(ORG), `custom_role_create:${ORG}`]);
    expect(tx.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(
      tx.organizationMemberRole.findFirst.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it('grants owner access with the same client', async () => {
    const { service, tx } = buildHarness();
    const emit = vi.fn().mockResolvedValue(undefined);

    await service.grantOwnerAccess(ORG, 'm-1', 'r-owner', FULL_CATALOG, emit);

    expect(emit).toHaveBeenCalledWith(tx, expect.anything());
  });

  it('propagates a failing emit so the enclosing transaction rolls back', async () => {
    const { service } = buildHarness();
    const emit = vi.fn().mockRejectedValue(new Error('event write failed'));

    await expect(service.archiveCustomRole('r-plain', ORG, FULL_CATALOG, emit)).rejects.toThrow('event write failed');
  });

  it('runs emit after the mutation, not before', async () => {
    const { service, tx } = buildHarness();
    const order: string[] = [];
    tx.organizationMemberRole.update.mockImplementation(async () => {
      order.push('mutation');
      return roleFixture('r-plain', ['device:read'], { archivedAt: new Date() });
    });
    const emit = vi.fn().mockImplementation(async () => {
      order.push('emit');
    });

    await service.archiveCustomRole('r-plain', ORG, FULL_CATALOG, emit);

    expect(order).toEqual(['mutation', 'emit']);
  });

  it('stays optional so existing callers are unaffected', async () => {
    const { service } = buildHarness();

    await expect(service.archiveCustomRole('r-plain', ORG, FULL_CATALOG)).resolves.toBeDefined();
  });
});

describe('RbacService role assignment emit', () => {
  const ownerMember = (id: string, assignedRoleId: string) => ({
    id,
    userId: `u-${id}`,
    organizationId: ORG,
    deletedAt: null,
    assignedRole: roleFixture('r-owner', ['device:read', 'device:write']),
    assignedRoleId,
    user: { banned: false, banExpires: null },
  });

  it('hands the role an ordinary assignment replaced to emit, read before the update', async () => {
    const { service, tx } = buildHarness();
    const held = { ...ownerMember('m-1', 'r-before'), assignedRole: roleFixture('r-before', ['device:read']) };
    tx.member.findUnique.mockResolvedValue(held);
    const order: string[] = [];
    tx.member.update.mockImplementation(async () => {
      order.push('update');
      return held;
    });
    const emit = vi.fn().mockImplementation(async () => {
      order.push('emit');
    });

    await service.assignRoleToMember(ORG, 'm-1', 'r-plain', { userId: 'actor', permissions: FULL_CATALOG }, emit);

    expect(emit).toHaveBeenCalledWith(tx, { previousRoleIdByMemberId: new Map([['m-1', 'r-before']]) });
    expect(order).toEqual(['update', 'emit']);
  });

  it('hands the replaced role of the member to emit when owner access is granted', async () => {
    const { service, tx } = buildHarness();
    tx.member.findUnique.mockResolvedValue({
      ...ownerMember('m-1', 'r-plain'),
      assignedRole: roleFixture('r-plain', ['device:read']),
    });
    const emit = vi.fn().mockResolvedValue(undefined);

    await service.grantOwnerAccess(ORG, 'm-1', 'r-owner', FULL_CATALOG, emit);

    expect(emit).toHaveBeenCalledWith(tx, { previousRoleIdByMemberId: new Map([['m-1', 'r-plain']]) });
  });

  it('hands the owner role the member held to emit when owner access is revoked', async () => {
    const { service, tx } = buildHarness();
    tx.member.findUnique.mockResolvedValue(ownerMember('m-1', 'r-owner'));
    tx.member.findMany.mockResolvedValue([ownerMember('m-1', 'r-owner'), ownerMember('m-2', 'r-owner')]);
    const emit = vi.fn().mockResolvedValue(undefined);

    await service.revokeOwnerAccess(ORG, 'm-1', 'r-plain', FULL_CATALOG, emit);

    expect(emit).toHaveBeenCalledWith(tx, { previousRoleIdByMemberId: new Map([['m-1', 'r-owner']]) });
  });

  it('hands both members replaced roles to emit when ownership is transferred', async () => {
    const { service, tx } = buildHarness();
    const source = ownerMember('m-src', 'r-owner');
    const recipient = { ...ownerMember('m-dst', 'r-plain'), assignedRole: roleFixture('r-plain', ['device:read']) };
    tx.member.findUnique.mockImplementation(async (args: { where: { id: string } }) =>
      args.where.id === 'm-src' ? source : recipient,
    );
    const emit = vi.fn().mockResolvedValue(undefined);

    await service.transferOwnership(ORG, 'm-src', 'm-dst', 'r-owner', 'r-plain', FULL_CATALOG, emit);

    expect(emit).toHaveBeenCalledWith(tx, {
      previousRoleIdByMemberId: new Map([
        ['m-src', 'r-owner'],
        ['m-dst', 'r-plain'],
      ]),
    });
  });
});

describe('RbacService.resolvePermissionRecords', () => {
  const KEYS = ['device:read', 'device:write'];
  const where = {
    OR: [
      { resource: 'device', action: 'read' },
      { resource: 'device', action: 'write' },
    ],
  };
  const rowsOf = (client: string) => [
    { id: `${client}-read`, resource: 'device', action: 'read' },
    { id: `${client}-write`, resource: 'device', action: 'write' },
  ];

  function buildLookup(givenRows = rowsOf('given')) {
    const rootFindMany = vi.fn().mockResolvedValue(rowsOf('root'));
    const givenFindMany = vi.fn().mockResolvedValue(givenRows);
    return {
      service: new RbacService(asPrisma({ permission: { findMany: rootFindMany } }), catalog),
      given: asPrisma({ permission: { findMany: givenFindMany } }),
      rootFindMany,
      givenFindMany,
    };
  }

  it('reads through the given client and not the root client', async () => {
    const { service, given, rootFindMany, givenFindMany } = buildLookup();

    await expect(service.resolvePermissionRecords(KEYS, given)).resolves.toEqual(rowsOf('given'));

    expect(givenFindMany).toHaveBeenCalledWith({ where });
    expect(rootFindMany).not.toHaveBeenCalled();
  });

  it('reads through the root client when no client is given', async () => {
    const { service, rootFindMany, givenFindMany } = buildLookup();

    await expect(service.resolvePermissionRecords(KEYS)).resolves.toEqual(rowsOf('root'));

    expect(rootFindMany).toHaveBeenCalledWith({ where });
    expect(givenFindMany).not.toHaveBeenCalled();
  });

  it('names each key that has no row in the given client', async () => {
    const { service, given, rootFindMany } = buildLookup(rowsOf('given').slice(0, 1));

    await expect(service.resolvePermissionRecords(KEYS, given)).rejects.toThrow(
      'Permissions missing from database (seed out of sync): device:write',
    );

    expect(rootFindMany).not.toHaveBeenCalled();
  });
});
