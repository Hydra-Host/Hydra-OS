import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { RoleAssignmentContext, RoleSnapshot } from '@repo/auth/rbac';
import type { Prisma } from '@repo/database';
import { AuthType, type IdentityContext } from 'src/auth/identity-context';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { ContextService, type PermissionIntent } from 'src/common/context/context.service';
import { AUDIT_ACTION_KEY, type AuditActionOptions } from 'src/event-log/audit-action.decorator';
import type { EventLogWrite } from 'src/event-log/event-log.types';
import { describe, expect, it, vi } from 'vitest';
import { OrganizationRolesController } from '../organization-roles.controller';
import { OrganizationRolesService } from '../organization-roles.service';
import { roleUpdateActionKey } from '../role-update-event';

const ORG = 'org-1';
const CREATED_ROLE_ID = '3f0f1d6e-0000-4000-8000-00000000r0le'.replace('r0le', '0001');
const grant = (resource: string, action: string) => ({ permission: { resource, action } });
const findCreatedRole = vi.fn(async () => ({ id: CREATED_ROLE_ID, rolePermissions: [] as ReturnType<typeof grant>[] }));
const TX = {
  organizationMemberRole: {
    findUniqueOrThrow: findCreatedRole,
    findUnique: async () => ({ name: 'Existing Role' }),
  },
  member: {
    findUniqueOrThrow: async () => ({ userId: 'u-target', user: { email: 'target@example.com' } }),
  },
} as unknown as Prisma.TransactionClient;

type Emit = (tx: Prisma.TransactionClient) => Promise<void>;
type AssignmentEmit = (tx: Prisma.TransactionClient, context: RoleAssignmentContext) => Promise<void>;
type RoleUpdateEmit = (tx: Prisma.TransactionClient, before: RoleSnapshot) => Promise<void>;

const BEFORE: RoleSnapshot = { name: 'Previous Role', description: 'Previous description' };

function ownerIdentity(): IdentityContext {
  return {
    authType: AuthType.Session,
    role: 'Owner',
    organizationId: ORG,
    organization: { id: ORG },
    permissions: new Set(['member:change-role']),
    session: { user: { id: 'u-1', email: 'owner@example.com' } },
  } as unknown as IdentityContext;
}

function build(previousRoleIds: Record<string, string> = {}) {
  const writes: EventLogWrite[] = [];
  const eventLog = {
    recordInTransaction: vi.fn(async (tx: Prisma.TransactionClient, write: EventLogWrite) => {
      expect(tx).toBe(TX);
      writes.push(write);
    }),
  };

  // Every mocked mutation invokes the emit callback it was handed, exactly as the real
  // service does inside its transaction.
  const runEmit = async (emit?: Emit) => {
    await emit?.(TX);
    return { id: 'result' };
  };

  const runAssignmentEmit = async (emit?: AssignmentEmit) => {
    await emit?.(TX, { previousRoleIdByMemberId: new Map(Object.entries(previousRoleIds)) });
    return { id: 'result' };
  };

  const rbacService = {
    isOwnerCapable: vi.fn().mockReturnValue(true),
    createCustomRole: vi.fn((_o, _d, _p, emit?: Emit) => runEmit(emit)),
    cloneSystemRole: vi.fn((_o, _s, _n, _sl, _p, emit?: Emit) => runEmit(emit)),
    updateRolePermissionsAndMetadata: vi.fn(async (_r, _o, _d, _ap, emit?: RoleUpdateEmit) => {
      await emit?.(TX, BEFORE);
      return { id: 'result' };
    }),
    archiveCustomRole: vi.fn((_r, _o, _p, emit?: Emit) => runEmit(emit)),
    assignRoleToMember: vi.fn((_o, _m, _r, _a, emit?: AssignmentEmit) => runAssignmentEmit(emit)),
    grantOwnerAccess: vi.fn((_o, _m, _r, _p, emit?: AssignmentEmit) => runAssignmentEmit(emit)),
    revokeOwnerAccess: vi.fn((_o, _m, _r, _p, emit?: AssignmentEmit) => runAssignmentEmit(emit)),
    transferOwnership: vi.fn((_o, _s, _r, _or, _sr, _p, emit?: AssignmentEmit) => runAssignmentEmit(emit)),
  };

  const contextService = new ContextService(new DesignationOperatorPolicy());
  const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), verbose: vi.fn() };
  const prisma = { member: { findUnique: vi.fn().mockResolvedValue(null) } };
  const ssoRepository = { findLockGateInfo: vi.fn().mockResolvedValue(null) };
  const service = new OrganizationRolesService(
    contextService,
    rbacService as never,
    eventLog as never,
    logger as never,
    prisma as never,
    ssoRepository as never,
  );

  const run = async (fn: () => Promise<unknown>) => {
    let result: unknown;
    await new Promise<void>((resolve) => {
      contextService.run(
        {
          requestId: 'req-1',
          identity: ownerIdentity(),
          method: 'POST',
          path: '/api/v1/organization/roles',
          ipAddress: '203.0.113.9',
          userAgent: 'vitest',
        },
        () => {
          void fn()
            .then((value) => {
              result = value;
            })
            .finally(resolve);
        },
      );
    });
    return result;
  };

  return { service, contextService, rbacService, eventLog, writes, run };
}

describe('OrganizationRolesService update expected version', () => {
  it('passes the expected version to the rbac service as a date, and omits it when absent', async () => {
    const { service, rbacService, run } = build();

    await run(() => service.update('r-1', { name: 'Renamed', expectedUpdatedAt: '2026-01-01T00:00:00.000Z' }));
    await run(() => service.update('r-1', { name: 'Renamed' }));

    const [first, second] = rbacService.updateRolePermissionsAndMetadata.mock.calls.map((call) => call[2]);
    expect(first.expectedUpdatedAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
    expect(second.expectedUpdatedAt).toBeUndefined();
  });
});

describe('OrganizationRolesService event capture', () => {
  it('labels a role permission change as role.permissions-changed, not member.role-changed', async () => {
    const { service, writes, run } = build();

    await run(() => service.update('r-1', { permissions: ['device:read'] }));

    expect(writes).toHaveLength(1);
    expect(writes[0].actionKey).toBe('role.permissions-changed');
    expect(writes[0].resource).toBe('role');
  });

  it('labels a rename as role.updated with the old and new name and no granted keys', async () => {
    const { service, writes, run } = build();

    await run(() => service.update('r-1', { name: 'Existing Role' }));

    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      resource: 'role',
      action: 'updated',
      actionKey: 'role.updated',
      targetId: 'r-1',
      targetLabel: 'Existing Role',
      metadata: { renamedFrom: 'Previous Role', renamedTo: 'Existing Role' },
    });
    expect(writes[0].metadata).not.toHaveProperty('grantedKeys');
  });

  it.each([
    ['a new description', 'New description'],
    ['a cleared description', null],
  ])('labels %s as role.updated with descriptionChanged', async (_case, description) => {
    const { service, writes, run } = build();

    await run(() => service.update('r-1', { description }));

    expect(writes[0].actionKey).toBe('role.updated');
    expect(writes[0].metadata).toEqual({ descriptionChanged: true });
  });

  it('records no rename or description change when the values match the role as it stood', async () => {
    const { service, writes, run } = build();

    await run(() => service.update('r-1', { name: BEFORE.name, description: BEFORE.description }));

    expect(writes[0].actionKey).toBe('role.updated');
    expect(writes[0].metadata).toEqual({});
  });

  it('labels a combined rename and permission change as role.permissions-changed carrying both', async () => {
    const { service, writes, run } = build();

    await run(() => service.update('r-1', { name: 'Existing Role', permissions: ['device:write', 'device:read'] }));

    expect(writes[0]).toMatchObject({
      action: 'permissions-changed',
      actionKey: 'role.permissions-changed',
      metadata: {
        grantedKeys: ['device:read', 'device:write'],
        renamedFrom: 'Previous Role',
        renamedTo: 'Existing Role',
      },
    });
  });

  it('labels the update route tier-2 row from the request body', () => {
    const options = new Reflector().get<AuditActionOptions>(
      AUDIT_ACTION_KEY,
      OrganizationRolesController.prototype.updateRolePermissions,
    );

    expect(options).toMatchObject({ resource: 'role', action: 'update' });
    expect(options.actionKey).toBe(roleUpdateActionKey);
  });

  it.each([
    [{ body: { permissions: ['device:read'] } }, 'role.permissions-changed'],
    [{ body: { permissions: [] } }, 'role.permissions-changed'],
    [{ body: { name: 'Renamed', permissions: ['device:read'] } }, 'role.permissions-changed'],
    [{ body: { name: 'Renamed' } }, 'role.updated'],
    [{ body: { description: null } }, 'role.updated'],
    [{ body: {} }, 'role.updated'],
    [{}, 'role.updated'],
    [{ body: 'not an object' }, 'role.updated'],
  ])('derives the attempted action key from %j', (request, expected) => {
    expect(roleUpdateActionKey(request)).toBe(expected);
  });

  it('labels a member role assignment as member.role-changed', async () => {
    const { service, writes, run } = build();

    await run(() => service.assignToMember('m-1', 'r-1'));

    expect(writes[0].actionKey).toBe('member.role-changed');
    expect(writes[0].resource).toBe('member');
  });

  it('pins the role-changed metadata to the in-tx member row and the assigned role', async () => {
    const { service, writes, run } = build();

    await run(() => service.assignToMember('m-1', 'r-1'));

    expect(writes[0].metadata).toMatchObject({ userId: 'u-target', assignedRoleId: 'r-1' });
  });

  it('labels role creation and cloning as role.created', async () => {
    const { service, writes, run } = build();

    await run(() => service.createCustom({ name: 'A', slug: 'a', permissions: [] }));
    await run(() => service.cloneSystemRole({ systemRoleId: 's-1', name: 'B', slug: 'b' }));

    expect(writes.map((write) => write.actionKey)).toEqual(['role.created', 'role.created']);
    expect(writes.map((write) => write.targetId)).toEqual([CREATED_ROLE_ID, CREATED_ROLE_ID]);
  });

  it('names the role a member held before an assignment on member.role-changed', async () => {
    const { service, writes, run } = build({ 'm-1': 'r-before' });

    await run(() => service.assignToMember('m-1', 'r-1'));

    expect(writes[0].metadata).toEqual({ userId: 'u-target', assignedRoleId: 'r-1', previousRoleId: 'r-before' });
  });

  it('records the sorted permission keys a created role holds', async () => {
    const { service, writes, run } = build();
    findCreatedRole.mockResolvedValueOnce({
      id: CREATED_ROLE_ID,
      rolePermissions: [grant('device', 'write'), grant('billing', 'read'), grant('device', 'read')],
    });

    await run(() => service.createCustom({ name: 'A', slug: 'a', permissions: [] }));

    expect(writes[0].metadata).toEqual({ grantedKeys: ['billing:read', 'device:read', 'device:write'] });
  });

  it('records the permission keys of a template create', async () => {
    const { service, writes, run } = build();
    findCreatedRole.mockResolvedValueOnce({ id: CREATED_ROLE_ID, rolePermissions: [grant('device', 'read')] });

    await run(() => service.createCustom({ name: 'A', slug: 'a', permissions: ['device:read'], templateId: 's-1' }));

    expect(writes[0].metadata).toEqual({ grantedKeys: ['device:read'] });
  });

  it('records the permission keys of a clone and the role it was cloned from', async () => {
    const { service, writes, run } = build();
    findCreatedRole.mockResolvedValueOnce({
      id: CREATED_ROLE_ID,
      rolePermissions: [grant('member', 'change-role'), grant('device', 'read')],
    });

    await run(() => service.cloneSystemRole({ systemRoleId: 's-1', name: 'B', slug: 'b' }));

    expect(writes[0].metadata).toEqual({ clonedFromRoleId: 's-1', grantedKeys: ['device:read', 'member:change-role'] });
  });

  it('records an empty key list for a created role with no permissions', async () => {
    const { service, writes, run } = build();

    await run(() => service.createCustom({ name: 'A', slug: 'a', permissions: [] }));

    expect(writes[0].metadata).toEqual({ grantedKeys: [] });
  });

  it('names the role an owner grant replaced', async () => {
    const { service, writes, run } = build({ 'm-1': 'r-before' });

    await run(() => service.grantOwnerAccess('m-1', 'r-owner'));

    expect(writes[0].metadata).toEqual({ ownerRoleId: 'r-owner', previousRoleId: 'r-before' });
  });

  it('names the owner role an owner revoke replaced', async () => {
    const { service, writes, run } = build({ 'm-1': 'r-owner' });

    await run(() => service.revokeOwnerAccess('m-1', 'r-plain'));

    expect(writes[0].metadata).toEqual({ replacementRoleId: 'r-plain', previousRoleId: 'r-owner' });
  });

  it('names the role each side of an ownership transfer held before', async () => {
    const { service, writes, run } = build({ 'm-src': 'r-owner', 'm-dst': 'r-before' });

    await run(() =>
      service.transferOwnership({
        sourceMemberId: 'm-src',
        recipientMemberId: 'm-dst',
        ownerRoleId: 'r-owner',
        sourceReplacementRoleId: 'r-plain',
      }),
    );

    expect(writes[0].metadata).toEqual({
      sourceMembershipId: 'm-src',
      sourceReplacementRoleId: 'r-plain',
      ownerRoleId: 'r-owner',
      previousRoleId: 'r-before',
      sourcePreviousRoleId: 'r-owner',
    });
  });

  it('labels archival as role.archived', async () => {
    const { service, writes, run } = build();

    await run(() => service.archiveCustom('r-1'));

    expect(writes[0].actionKey).toBe('role.archived');
  });

  it('records ownership transfer even though requireOwnerSession never calls requirePermission', async () => {
    const { service, contextService, writes, run } = build();
    const requirePermission = vi.spyOn(contextService, 'requirePermission');

    await run(() =>
      service.transferOwnership({
        sourceMemberId: 'm-src',
        recipientMemberId: 'm-dst',
        ownerRoleId: 'r-owner',
        sourceReplacementRoleId: 'r-plain',
      }),
    );

    expect(requirePermission).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
    expect(writes[0].actionKey).toBe('organization.ownership-transferred');
  });

  it('records a transfer as one row targeting the recipient with the source in metadata', async () => {
    const { service, writes, run } = build();

    await run(() =>
      service.transferOwnership({
        sourceMemberId: 'm-src',
        recipientMemberId: 'm-dst',
        ownerRoleId: 'r-owner',
        sourceReplacementRoleId: 'r-plain',
      }),
    );

    expect(writes).toHaveLength(1);
    expect(writes[0].targetId).toBe('m-dst');
    expect(writes[0].metadata).toMatchObject({
      sourceMembershipId: 'm-src',
      sourceReplacementRoleId: 'r-plain',
    });
  });

  it('records owner grant and revoke with distinct action keys', async () => {
    const { service, writes, run } = build();

    await run(() => service.grantOwnerAccess('m-1', 'r-owner'));
    await run(() => service.revokeOwnerAccess('m-1', 'r-plain'));

    expect(writes.map((write) => write.actionKey)).toEqual([
      'organization.owner-granted',
      'organization.owner-revoked',
    ]);
  });

  it('marks every governance event as atomic evidence', async () => {
    const { service, writes, run } = build();

    await run(() => service.update('r-1', { permissions: ['device:read'] }));
    await run(() => service.grantOwnerAccess('m-1', 'r-owner'));

    for (const write of writes) {
      expect(write.tier).toBe('EVIDENCE');
      expect(write.durability).toBe('ATOMIC');
      expect(write.outcome).toBe('SUCCEEDED');
      expect(write.organizationId).toBe(ORG);
    }
  });

  it('carries the request provenance the tier 2 interceptor records', async () => {
    const { service, writes, run } = build();

    await run(() => service.archiveCustom('r-1'));

    expect(writes[0]).toMatchObject({
      method: 'POST',
      path: '/api/v1/organization/roles',
      ipAddress: '203.0.113.9',
      userAgent: 'vitest',
    });
  });

  it('labels permission changes and archival with the role name', async () => {
    const { service, writes, run } = build();

    await run(() => service.update('r-1', { permissions: ['device:read'] }));
    await run(() => service.archiveCustom('r-1'));

    expect(writes.map((write) => write.targetLabel)).toEqual(['Existing Role', 'Existing Role']);
  });

  it('attributes the acting session user', async () => {
    const { service, writes, run } = build();

    await run(() => service.assignToMember('m-1', 'r-1'));

    expect(writes[0]).toMatchObject({ actorType: 'UI', actorId: 'u-1', actorLabel: 'owner@example.com' });
  });

  it('supersedes the permission intent only after the mutation resolves', async () => {
    const { service, contextService, run } = build();
    const finalize = vi.spyOn(contextService, 'finalizeIntents');

    await run(() => service.update('r-1', { permissions: ['device:read'] }));

    expect(finalize).toHaveBeenCalledOnce();
  });

  it('leaves the intent unfinalized when the mutation fails', async () => {
    const { service, contextService, rbacService, run } = build();
    rbacService.updateRolePermissionsAndMetadata.mockRejectedValueOnce(new Error('db down'));
    const finalize = vi.spyOn(contextService, 'finalizeIntents');

    await run(() => service.update('r-1', { permissions: ['device:read'] }).catch(() => undefined));

    expect(finalize).not.toHaveBeenCalled();
  });

  it('leaves a denied intent behind when owner management is refused', async () => {
    const { service, contextService, rbacService, run } = build();
    rbacService.isOwnerCapable.mockReturnValue(false);
    let intents: PermissionIntent[] = [];

    await run(async () => {
      await service.grantOwnerAccess('m-1', 'r-owner').catch(() => undefined);
      intents = contextService.drainIntents();
      return undefined;
    });

    expect(intents).toEqual([
      expect.objectContaining({ resource: 'organization', action: 'manage-owners', denied: true }),
    ]);
  });

  it('supersedes the owner intent once the transfer commits', async () => {
    const { service, contextService, run } = build();
    let recorded = false;
    let pending: PermissionIntent[] = [];

    await run(async () => {
      await service.transferOwnership({
        sourceMemberId: 'm-src',
        recipientMemberId: 'm-dst',
        ownerRoleId: 'r-owner',
        sourceReplacementRoleId: 'r-plain',
      });
      recorded = contextService.hasSupersededIntents;
      pending = contextService.drainIntents();
      return undefined;
    });

    expect(recorded).toBe(true);
    expect(pending).toEqual([]);
  });

  it('still rejects an api-key caller from owner management', async () => {
    const { service, contextService, writes } = build();
    const apiKeyIdentity = { ...ownerIdentity(), authType: AuthType.ApiKey } as unknown as IdentityContext;

    await new Promise<void>((resolve) => {
      contextService.run({ requestId: 'r', identity: apiKeyIdentity }, () => {
        void expect(service.grantOwnerAccess('m-1', 'r-owner')).rejects.toThrow(ForbiddenException).then(resolve);
      });
    });

    expect(writes).toHaveLength(0);
  });
});
