import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { PrismaClient } from '@repo/database';
import { describe, expect, it, vi } from 'vitest';

import { RbacService } from '../rbac/rbac.service';
import type { RbacConfig } from '../rbac/types';

const ORG = 'org-1';
const asPrisma = (mock: object) => mock as unknown as PrismaClient;

const baseCatalog: RbacConfig = {
  permissions: [
    { resource: 'device', action: 'read', description: '', audit: 'read-only' },
    { resource: 'device', action: 'write', description: '', audit: 'mutating' },
  ],
  systemRoles: [],
};
const composedCatalog: RbacConfig = {
  permissions: [
    ...baseCatalog.permissions,
    { resource: 'ext.servers', action: 'read', description: '', audit: 'read-only' },
  ],
  systemRoles: [],
};
const ownerCatalog: RbacConfig = {
  permissions: [
    ...baseCatalog.permissions,
    { resource: 'organization', action: 'manage-owners', description: '', audit: 'mutating' },
  ],
  systemRoles: [],
};

type Grant = { permissionId: string; permission: { resource: string; action: string } };

const grant = (permissionId: string, resource: string, action: string): Grant => ({
  permissionId,
  permission: { resource, action },
});
const readGrant = grant('p-read', 'device', 'read');
const writeGrant = grant('p-write', 'device', 'write');
const extGrant = grant('p-ext', 'ext.servers', 'read');
const ownerGrant = grant('p-owner', 'organization', 'manage-owners');

const asActor = (keys: string[]) => ({ userId: 'u-actor', permissions: new Set(keys) });

const visibleToOrg = {
  archivedAt: null,
  OR: [{ organizationId: ORG }, { isSystem: true, organizationId: null }],
};

const LOADED_AT = new Date('2026-01-01T00:00:00.000Z');

const build = (
  config: RbacConfig,
  resolvedRecords: object[] = [{ id: 'p-write', resource: 'device', action: 'write' }],
  rolePermissions: Grant[] = [],
  isSystem = false,
  roleOrganizationId: string | null = ORG,
) => {
  const deleteMany = vi.fn();
  const createMany = vi.fn();
  const role = {
    id: 'r',
    name: 'Role',
    description: 'Before',
    archivedAt: null,
    isSystem,
    organizationId: roleOrganizationId,
    updatedAt: LOADED_AT,
    rolePermissions,
    _count: { members: 0, invitations: 0 },
  };
  const update = vi.fn().mockResolvedValue(role);
  const findFirst = vi.fn().mockResolvedValue(null);
  const memberFindFirst = vi.fn().mockResolvedValue(null);
  const txFindUnique = vi.fn().mockResolvedValue(role);
  const tx = {
    $executeRaw: vi.fn(),
    organizationMemberRole: {
      findUnique: txFindUnique,
      findFirst,
      update,
    },
    member: { findFirst: memberFindFirst },
    rolePermission: {
      deleteMany,
      createMany,
    },
  };
  const $transaction = vi.fn(async (cb: (tx_: unknown) => Promise<unknown>) => cb(tx));
  const listRoles = vi.fn().mockResolvedValue([]);
  const prisma = asPrisma({
    organizationMemberRole: { findMany: listRoles },
    permission: {
      findMany: vi.fn().mockResolvedValue(resolvedRecords),
    },
    $transaction,
  });
  return {
    service: new RbacService(prisma, config),
    tx,
    listRoles,
    findFirst,
    memberFindFirst,
    deleteMany,
    createMany,
    update,
    txFindUnique,
    $transaction,
  };
};

describe('RbacService.updateRolePermissionsAndMetadata permission replacement', () => {
  const actor = asActor(['device:read', 'device:write']);

  it('replaces the existing grants with the incoming set', async () => {
    const { service, deleteMany, createMany } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'] }, actor);
    expect(deleteMany).toHaveBeenCalledWith({ where: { roleId: 'r', permissionId: { in: ['p-read'] } } });
    expect(createMany).toHaveBeenCalledWith({
      data: [{ roleId: 'r', permissionId: 'p-write' }],
      skipDuplicates: true,
    });
  });

  it('treats a role carrying a grant outside the configured catalog as not found, before any write', async () => {
    const { service, deleteMany, update } = build(baseCatalog, undefined, [readGrant, extGrant]);
    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'] }, actor),
    ).rejects.toThrow(NotFoundException);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('replaces every existing grant when the catalog covers them all (composed-catalog instance)', async () => {
    const { service, deleteMany, createMany } = build(composedCatalog, undefined, [readGrant, extGrant]);
    await service.updateRolePermissionsAndMetadata(
      'r',
      ORG,
      { permissions: ['device:write'] },
      asActor([...actor.permissions, 'ext.servers:read']),
    );
    expect(deleteMany).toHaveBeenCalledWith({ where: { roleId: 'r', permissionId: { in: ['p-read', 'p-ext'] } } });
    expect(createMany).toHaveBeenCalledWith({
      data: [{ roleId: 'r', permissionId: 'p-write' }],
      skipDuplicates: true,
    });
  });

  it('clears every grant for an empty incoming set', async () => {
    const { service, deleteMany, createMany } = build(baseCatalog, [], [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { permissions: [] }, actor);
    expect(deleteMany).toHaveBeenCalledWith({ where: { roleId: 'r', permissionId: { in: ['p-read'] } } });
    expect(createMany).toHaveBeenCalledWith({ data: [], skipDuplicates: true });
  });

  it('rejects incoming keys unknown to the configured catalog before opening a transaction', async () => {
    const { service, $transaction } = build(baseCatalog);
    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['ext.servers:read'] }, actor),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['bogus:key'] }, actor),
    ).rejects.toThrow(/Invalid permission key/);
    expect($transaction).not.toHaveBeenCalled();
  });

  it('rejects downgrading a role that the actor does not already dominate', async () => {
    const { service, deleteMany, update } = build(
      baseCatalog,
      [{ id: 'p-read', resource: 'device', action: 'read' }],
      [readGrant, writeGrant],
    );

    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:read'] }, asActor(['device:read'])),
    ).rejects.toThrow(ForbiddenException);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects ordinary-to-owner permission updates', async () => {
    const { service, deleteMany } = build(
      ownerCatalog,
      [
        { id: 'p-read', resource: 'device', action: 'read' },
        { id: 'p-write', resource: 'device', action: 'write' },
        { id: 'p-owner', resource: 'organization', action: 'manage-owners' },
      ],
      [readGrant],
    );

    await expect(
      service.updateRolePermissionsAndMetadata(
        'r',
        ORG,
        { permissions: ['device:read', 'device:write', 'organization:manage-owners'] },
        asActor(['device:read', 'device:write', 'organization:manage-owners']),
      ),
    ).rejects.toThrow('Role owner capability can only change through dedicated owner-management flows');
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('rejects owner-to-ordinary permission updates', async () => {
    const { service, deleteMany } = build(
      ownerCatalog,
      [
        { id: 'p-read', resource: 'device', action: 'read' },
        { id: 'p-write', resource: 'device', action: 'write' },
      ],
      [readGrant, writeGrant, ownerGrant],
    );

    await expect(
      service.updateRolePermissionsAndMetadata(
        'r',
        ORG,
        { permissions: ['device:read', 'device:write'] },
        asActor(['device:read', 'device:write', 'organization:manage-owners']),
      ),
    ).rejects.toThrow('Role owner capability can only change through dedicated owner-management flows');
    expect(deleteMany).not.toHaveBeenCalled();
  });
});

describe('RbacService.updateRolePermissionsAndMetadata atomicity', () => {
  const actor = asActor(['device:read', 'device:write']);

  it('replaces permissions and updates metadata inside a single transaction', async () => {
    const { service, deleteMany, createMany, update, $transaction } = build(baseCatalog, undefined, [readGrant]);

    await service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'], name: 'Renamed' }, actor);

    expect($transaction).toHaveBeenCalledTimes(1);
    expect(deleteMany).toHaveBeenCalledWith({ where: { roleId: 'r', permissionId: { in: ['p-read'] } } });
    expect(createMany).toHaveBeenCalledWith({
      data: [{ roleId: 'r', permissionId: 'p-write' }],
      skipDuplicates: true,
    });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'r' }, data: { name: 'Renamed', updatedAt: expect.any(Date) } }));
  });

  it('skips the permission replace entirely when only metadata changes', async () => {
    const { service, deleteMany, createMany } = build(baseCatalog, undefined, [readGrant]);

    await service.updateRolePermissionsAndMetadata('r', ORG, { description: 'Updated' }, actor);

    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
  });

  it('rejects the whole update when the actor cannot manage the role, before any write', async () => {
    const { service, $transaction, deleteMany, update } = build(
      baseCatalog,
      [{ id: 'p-read', resource: 'device', action: 'read' }],
      [readGrant, writeGrant],
    );

    await expect(
      service.updateRolePermissionsAndMetadata(
        'r',
        ORG,
        { permissions: ['device:read'], name: 'Renamed' },
        asActor(['device:read']),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect($transaction).toHaveBeenCalledTimes(1);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('rejects metadata-only changes to a role the actor does not dominate', async () => {
    const { service, update } = build(baseCatalog, [], [writeGrant]);

    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Downgraded' }, asActor(['device:read'])),
    ).rejects.toThrow(ForbiddenException);
    expect(update).not.toHaveBeenCalled();
  });

  it('returns the refreshed role from the transaction with its owner capability', async () => {
    const { service, update, txFindUnique } = build(baseCatalog, [], [readGrant]);

    const result = await service.updateRolePermissionsAndMetadata(
      'r',
      ORG,
      { name: 'Renamed', description: 'Updated' },
      asActor(['device:read']),
    );

    expect(update).toHaveBeenCalledWith({
      where: { id: 'r' },
      data: { name: 'Renamed', description: 'Updated', updatedAt: expect.any(Date) },
      include: {
        rolePermissions: { include: { permission: true } },
        _count: {
          select: {
            members: { where: { organizationId: ORG, deletedAt: null } },
            invitations: {
              where: { organizationId: ORG, status: 'pending', expiresAt: { gt: expect.any(Date) } },
            },
          },
        },
      },
    });
    expect(txFindUnique).toHaveBeenCalledTimes(1);
    expect(result).toEqual(expect.objectContaining({ id: 'r', isSystem: false, isOwnerCapable: false }));
  });
});

describe('RbacService.updateRolePermissionsAndMetadata partial updates', () => {
  const actor = asActor(['device:read', 'device:write']);

  it('renames without touching permissions or description', async () => {
    const { service, update, deleteMany } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Renamed' }, actor);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { name: 'Renamed', updatedAt: expect.any(Date) } }));
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('updates the description only', async () => {
    const { service, update } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { description: 'New' }, actor);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { description: 'New', updatedAt: expect.any(Date) } }));
  });

  it('clears the description with null', async () => {
    const { service, update } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { description: null }, actor);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { description: null, updatedAt: expect.any(Date) } }));
  });

  it('replaces permissions only', async () => {
    const { service, createMany, update } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'] }, actor);
    expect(createMany).toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { updatedAt: expect.any(Date) } }));
  });

  it('rejects system roles before writing', async () => {
    const { service, update } = build(baseCatalog, undefined, [readGrant], true, null);
    await expect(service.updateRolePermissionsAndMetadata('r', ORG, { name: 'X' }, actor)).rejects.toThrow(
      'System roles cannot be modified',
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('checks a new name against active org roles and global system roles, case-insensitively, excluding itself', async () => {
    const { service, findFirst } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Taken' }, actor);
    expect(findFirst).toHaveBeenCalledWith({
      where: { ...visibleToOrg, id: { not: 'r' }, name: { equals: 'Taken', mode: 'insensitive' } },
      select: { id: true },
    });
  });

  it('lists the same visible roles the name check compares against', async () => {
    const { service, listRoles } = build(baseCatalog);
    await service.listOrganizationRoles(ORG);
    expect(listRoles).toHaveBeenCalledWith(expect.objectContaining({ where: visibleToOrg }));
  });

  it('rejects a name already in use with 400', async () => {
    const { service, findFirst, update } = build(baseCatalog, undefined, [readGrant]);
    findFirst.mockResolvedValueOnce({ id: 'other' });
    await expect(service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Taken' }, actor)).rejects.toThrow(
      new BadRequestException('Role name "Taken" is already in use'),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('allows a case-only rename of the role itself', async () => {
    const { service, findFirst, update } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { name: 'ROLE' }, actor);
    expect(findFirst).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: { name: 'ROLE', updatedAt: expect.any(Date) } }));
  });

  it('skips the name check when the name is unchanged', async () => {
    const { service, findFirst, update } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Role' }, actor);
    expect(findFirst).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledOnce();
  });

  it('passes the transaction client and the pre-update name and description to emit', async () => {
    const { service, tx } = build(baseCatalog, undefined, [readGrant]);
    const emit = vi.fn().mockResolvedValue(undefined);
    await service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Renamed' }, actor, emit);
    expect(emit).toHaveBeenCalledWith(tx, { name: 'Role', description: 'Before' });
  });
});

describe('RbacService.updateRolePermissionsAndMetadata holder dominance', () => {
  const equalActor = asActor(['device:read', 'device:write']);
  const forbidden =
    'Cannot remove permissions from a role that other members hold unless you strictly dominate the role';
  const holderCatalog: RbacConfig = {
    permissions: [
      ...baseCatalog.permissions,
      { resource: 'device', action: 'delete', description: '', audit: 'mutating' },
    ],
    systemRoles: [],
  };
  const readRecord = [{ id: 'p-read', resource: 'device', action: 'read' }];

  it('refuses to remove permissions the actor only equals while another member holds the role', async () => {
    const { service, memberFindFirst, deleteMany, createMany, update } = build(holderCatalog, readRecord, [
      readGrant,
      writeGrant,
    ]);
    memberFindFirst.mockResolvedValueOnce({ id: 'm-peer' });
    const emit = vi.fn();

    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:read'] }, equalActor, emit),
    ).rejects.toThrow(new ForbiddenException(forbidden));
    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('applies the removal when the actor strictly dominates the role', async () => {
    const { service, memberFindFirst, deleteMany, createMany, update } = build(holderCatalog, [], [readGrant]);
    memberFindFirst.mockResolvedValue({ id: 'm-peer' });

    await service.updateRolePermissionsAndMetadata('r', ORG, { permissions: [] }, equalActor);

    expect(memberFindFirst).not.toHaveBeenCalled();
    expect(deleteMany).toHaveBeenCalledOnce();
    expect(createMany).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
  });

  it('applies the removal when no member other than the actor holds the role', async () => {
    const { service, memberFindFirst, deleteMany, createMany, update } = build(holderCatalog, readRecord, [
      readGrant,
      writeGrant,
    ]);

    await service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:read'] }, equalActor);

    expect(memberFindFirst).toHaveBeenCalledOnce();
    expect(deleteMany).toHaveBeenCalledOnce();
    expect(createMany).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
  });

  it('looks for another active holder of this role in this organization, excluding the actor', async () => {
    const { service, memberFindFirst } = build(holderCatalog, readRecord, [readGrant, writeGrant]);

    await service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:read'] }, equalActor);

    expect(memberFindFirst).toHaveBeenCalledWith({
      where: { assignedRoleId: 'r', organizationId: ORG, deletedAt: null, userId: { not: 'u-actor' } },
      select: { id: true },
    });
  });

  it('does not look up holders when the edit removes no permission', async () => {
    const { service, memberFindFirst, createMany } = build(
      baseCatalog,
      [
        { id: 'p-read', resource: 'device', action: 'read' },
        { id: 'p-write', resource: 'device', action: 'write' },
      ],
      [readGrant, writeGrant],
    );
    memberFindFirst.mockResolvedValue({ id: 'm-peer' });

    await service.updateRolePermissionsAndMetadata(
      'r',
      ORG,
      { permissions: ['device:read', 'device:write'] },
      equalActor,
    );

    expect(memberFindFirst).not.toHaveBeenCalled();
    expect(createMany).toHaveBeenCalledOnce();
  });

  it('does not look up holders when only the name or description changes', async () => {
    const { service, memberFindFirst, update } = build(holderCatalog, undefined, [readGrant, writeGrant]);
    memberFindFirst.mockResolvedValue({ id: 'm-peer' });

    await service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Renamed', description: 'New' }, equalActor);

    expect(memberFindFirst).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledOnce();
  });
});

describe('RbacService.updateRolePermissionsAndMetadata expected version', () => {
  const actor = asActor(['device:read', 'device:write']);
  const stale = new Date(LOADED_AT.getTime() - 1000);

  it('refuses a stale version with a conflict and writes nothing', async () => {
    const { service, deleteMany, createMany, update } = build(baseCatalog, undefined, [readGrant]);
    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'], expectedUpdatedAt: stale }, actor),
    ).rejects.toThrow(ConflictException);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('answers 403 for a system role before the version is compared', async () => {
    const { service, deleteMany, createMany, update } = build(baseCatalog, undefined, [readGrant], true);
    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'], expectedUpdatedAt: stale }, actor),
    ).rejects.toThrow(ForbiddenException);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('answers 403 for a role the actor does not dominate before the version is compared', async () => {
    const { service, deleteMany, createMany, update } = build(baseCatalog, [], [writeGrant]);
    await expect(
      service.updateRolePermissionsAndMetadata(
        'r',
        ORG,
        { name: 'Renamed', expectedUpdatedAt: stale },
        asActor(['device:read']),
      ),
    ).rejects.toThrow(ForbiddenException);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('answers 404 for a role of another organization before the version is compared', async () => {
    const { service, deleteMany, createMany, update } = build(baseCatalog, undefined, [readGrant], false, 'org-2');
    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'], expectedUpdatedAt: stale }, actor),
    ).rejects.toThrow(NotFoundException);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('answers 404 for an archived role before the version is compared', async () => {
    const { service, txFindUnique, deleteMany, createMany, update } = build(baseCatalog, undefined, [readGrant]);
    const role = await txFindUnique();
    txFindUnique.mockResolvedValueOnce({ ...role, archivedAt: new Date() });
    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'], expectedUpdatedAt: stale }, actor),
    ).rejects.toThrow(NotFoundException);
    expect(deleteMany).not.toHaveBeenCalled();
    expect(createMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses a stale version on a metadata-only edit', async () => {
    const { service, update } = build(baseCatalog, undefined, [readGrant]);
    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Renamed', expectedUpdatedAt: stale }, actor),
    ).rejects.toThrow(ConflictException);
    expect(update).not.toHaveBeenCalled();
  });

  it('does not emit an event for a refused edit', async () => {
    const { service } = build(baseCatalog, undefined, [readGrant]);
    const emit = vi.fn();
    await expect(
      service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Renamed', expectedUpdatedAt: stale }, actor, emit),
    ).rejects.toThrow(ConflictException);
    expect(emit).not.toHaveBeenCalled();
  });

  it('applies the edit when the version matches, comparing instants rather than objects', async () => {
    const { service, deleteMany, createMany, update } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata(
      'r',
      ORG,
      { permissions: ['device:write'], expectedUpdatedAt: new Date(LOADED_AT.getTime()) },
      actor,
    );
    expect(deleteMany).toHaveBeenCalledOnce();
    expect(createMany).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
  });

  it('keeps last-write-wins when no version is sent', async () => {
    const { service, update } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'] }, actor);
    expect(update).toHaveBeenCalledOnce();
  });

  it('does not send the expected version to the role update', async () => {
    const { service, update } = build(baseCatalog, undefined, [readGrant]);
    await service.updateRolePermissionsAndMetadata('r', ORG, { name: 'Renamed', expectedUpdatedAt: LOADED_AT }, actor);
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { name: 'Renamed', updatedAt: expect.any(Date) } }),
    );
  });

  it('moves updatedAt to the time of a permission-only edit', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-02-01T00:00:00.000Z'));
    try {
      const { service, update } = build(baseCatalog, undefined, [readGrant]);
      await service.updateRolePermissionsAndMetadata('r', ORG, { permissions: ['device:write'] }, actor);
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ data: { updatedAt: new Date('2026-02-01T00:00:00.000Z') } }),
      );
    } finally {
      vi.useRealTimers();
    }
  });
});
