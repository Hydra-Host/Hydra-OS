import { HttpStatus } from '@nestjs/common';
import { OrganizationMembershipRole } from '@repo/database';
import { AuthType } from 'src/auth/identity-context';
import { describe, expect, it, vi } from 'vitest';

import type { SsoLockGateInfo } from '../../sso/organization-sso.repository';
import { OrganizationMembershipsService } from '../organization-members.service';

const assignedRole = {
  id: 'role-reader',
  name: 'Reader',
  slug: 'reader',
  isSystem: false,
  rolePermissions: [{ permission: { resource: 'member', action: 'read' } }],
};

function build(
  membership: object | null = { id: 'member-1', userId: 'target', assignedRole, user: { email: 'target@example.com' } },
  ssoLockGate: SsoLockGateInfo | null = null,
) {
  const deleted = {
    id: 'member-1',
    userId: 'target',
    organizationId: 'org-1',
    role: OrganizationMembershipRole.Member,
    assignedRoleId: assignedRole.id,
    assignedRole,
    user: { email: 'target@example.com' },
  };
  const repo = {
    findByIdAndOrganizationId: vi.fn().mockResolvedValue(membership ?? null),
    requireSystemRoleId: vi.fn().mockResolvedValue('role-admin'),
    delete: vi.fn().mockResolvedValue(deleted),
    setDefaultOrganization: vi.fn(),
    findByOrganizationIdPaginated: vi.fn(),
  };
  const ssoRepository = {
    findLockGateInfo: vi.fn().mockResolvedValue(ssoLockGate),
  };
  const context = {
    organizationId: 'org-1',
    userId: 'actor',
    email: 'actor@example.com',
    requestId: 'req-1',
    permissions: new Set(['member:read', 'member:delete', 'member:change-role']),
    requirePermission: vi.fn(),
    pushIntent: vi.fn().mockReturnValue('intent-1'),
    finalizeIntents: vi.fn(),
    actorFields: vi.fn().mockReturnValue({
      actorType: 'UI',
      actorId: 'actor',
      actorLabel: 'actor@example.com',
      apiKeyId: null,
      apiKeyLabel: null,
    }),
    requestFields: vi.fn().mockReturnValue({ method: null, path: null, ipAddress: null, userAgent: null }),
    buildAuditPayload: vi.fn().mockReturnValue({
      triggeredBy: 'actor',
      triggeredByEmail: 'actor@example.com',
      organizationId: 'org-1',
    }),
  };
  const tx = {};
  const prisma = { $transaction: vi.fn((fn: (client: unknown) => unknown) => fn(tx)) };
  const rbac = {
    assertOrdinaryMemberActionAllowed: vi.fn(),
    assignRoleToMember: vi.fn(),
    withOwnerLock: vi.fn((_organizationId: string, fn: (client: unknown) => unknown) => prisma.$transaction(fn)),
  };
  const eventBus = { emit: vi.fn() };
  const eventLog = { recordInTransaction: vi.fn() };
  const logger = { log: vi.fn() };
  const service = new OrganizationMembershipsService(
    repo as never,
    context as never,
    rbac as never,
    eventBus as never,
    eventLog as never,
    prisma as never,
    ssoRepository as never,
    logger as never,
  );
  return { service, repo, context, rbac, eventBus, eventLog, prisma, tx, logger, ssoRepository };
}

describe('OrganizationMembershipsService', () => {
  it('returns 404 for a member outside the active organization', async () => {
    const { service, repo } = build(null);
    await expect(service.removeOrganizationMembership('missing')).rejects.toMatchObject({
      status: HttpStatus.NOT_FOUND,
    });
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('applies shared dominance policy before removal and writes an audit event', async () => {
    const { service, repo, context, rbac, eventBus, logger } = build();
    await service.removeOrganizationMembership('member-1');
    expect(context.requirePermission).toHaveBeenCalledWith('member', 'delete');
    expect(rbac.assertOrdinaryMemberActionAllowed).toHaveBeenCalledWith(
      { userId: 'actor', permissions: context.permissions },
      expect.objectContaining({ userId: 'target' }),
    );
    expect(repo.delete).toHaveBeenCalledWith('member-1', expect.anything());
    expect(eventBus.emit).toHaveBeenCalledWith('member.removed', expect.objectContaining({ userId: 'target' }));
    expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('actor@example.com'));
  });

  it('checks the removal policy against the member as read under the owner lock', async () => {
    const { service, repo, rbac, tx } = build();
    const promoted = { id: 'member-1', userId: 'target', assignedRole: { ...assignedRole, name: 'Owner' } };
    repo.findByIdAndOrganizationId.mockResolvedValueOnce({ id: 'member-1', userId: 'target', assignedRole });
    repo.findByIdAndOrganizationId.mockResolvedValueOnce(promoted);

    await service.removeOrganizationMembership('member-1');

    expect(rbac.withOwnerLock).toHaveBeenCalledWith('org-1', expect.any(Function));
    expect(repo.findByIdAndOrganizationId).toHaveBeenLastCalledWith('member-1', 'org-1', tx);
    expect(rbac.assertOrdinaryMemberActionAllowed).toHaveBeenCalledWith(expect.anything(), promoted);
  });

  it('returns 404 when the member is removed before the owner lock is held', async () => {
    const { service, repo } = build();
    repo.findByIdAndOrganizationId.mockResolvedValueOnce({ id: 'member-1', userId: 'target', assignedRole });
    repo.findByIdAndOrganizationId.mockResolvedValueOnce(null);

    await expect(service.removeOrganizationMembership('member-1')).rejects.toMatchObject({
      status: HttpStatus.NOT_FOUND,
    });
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('propagates removal-policy rejection without deleting or emitting', async () => {
    const { service, repo, rbac, eventBus } = build();
    rbac.assertOrdinaryMemberActionAllowed.mockImplementation(() => {
      throw new Error('policy rejected');
    });

    await expect(service.removeOrganizationMembership('member-1')).rejects.toThrow('policy rejected');

    expect(repo.delete).not.toHaveBeenCalled();
    expect(eventBus.emit).not.toHaveBeenCalled();
  });

  it('allows self-removal of an ordinary assigned role without delete permission', async () => {
    const { service, context, repo } = build({
      id: 'member-1',
      userId: 'actor',
      assignedRole,
    });

    await service.removeOrganizationMembership('member-1');

    expect(context.requirePermission).not.toHaveBeenCalledWith('member', 'delete');
    expect(repo.delete).toHaveBeenCalledWith('member-1', expect.anything());
  });

  it('delegates the legacy enum endpoint to the ordinary RBAC assignment path', async () => {
    const { service, repo, context, rbac, ssoRepository } = build();
    await service.updateOrganizationMembershipRole('member-1', { role: OrganizationMembershipRole.Admin });
    expect(ssoRepository.findLockGateInfo).toHaveBeenCalledWith('org-1');
    expect(repo.requireSystemRoleId).toHaveBeenCalledWith(OrganizationMembershipRole.Admin);
    expect(rbac.assignRoleToMember).toHaveBeenCalledWith(
      'org-1',
      'member-1',
      'role-admin',
      { userId: 'actor', permissions: context.permissions },
      expect.any(Function),
    );
  });

  it('returns 404 when changing the role of a member outside the active organization', async () => {
    const { service, rbac } = build(null);
    await expect(
      service.updateOrganizationMembershipRole('missing', { role: OrganizationMembershipRole.Admin }),
    ).rejects.toMatchObject({ status: HttpStatus.NOT_FOUND });
    expect(rbac.assignRoleToMember).not.toHaveBeenCalled();
  });

  it("rejects a manual role edit when the member's role is managed by the organization's IdP role mapping", async () => {
    const { service, rbac, repo } = build(undefined, {
      domain: 'example.com',
      exactDomain: false,
      enabled: true,
      rolesClaimName: 'roles',
      roleMappingCount: 1,
    });

    await expect(
      service.updateOrganizationMembershipRole('member-1', { role: OrganizationMembershipRole.Admin }),
    ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });

    expect(rbac.assignRoleToMember).not.toHaveBeenCalled();
    expect(repo.requireSystemRoleId).not.toHaveBeenCalled();
  });

  it('allows a manual role edit when SSO is enabled but role-mapping is not configured', async () => {
    const { service, rbac } = build(undefined, {
      domain: 'example.com',
      exactDomain: false,
      enabled: true,
      rolesClaimName: null,
      roleMappingCount: 0,
    });

    await service.updateOrganizationMembershipRole('member-1', { role: OrganizationMembershipRole.Admin });

    expect(rbac.assignRoleToMember).toHaveBeenCalledTimes(1);
  });

  it("allows a manual role edit when the member's email domain does not match the SSO provider's domain", async () => {
    const { service, rbac } = build(undefined, {
      domain: 'someoneelse.example',
      exactDomain: false,
      enabled: true,
      rolesClaimName: 'roles',
      roleMappingCount: 1,
    });

    await service.updateOrganizationMembershipRole('member-1', { role: OrganizationMembershipRole.Admin });

    expect(rbac.assignRoleToMember).toHaveBeenCalledTimes(1);
  });

  it("flags a member's roleLockedByIdp when their role is IdP-managed, per-member for a mixed page", async () => {
    const { service, repo, context } = build(undefined, {
      domain: 'example.com',
      exactDomain: false,
      enabled: true,
      rolesClaimName: 'roles',
      roleMappingCount: 1,
    });
    repo.findByOrganizationIdPaginated.mockResolvedValue({
      data: [
        { id: 'm-locked', userId: 'u1', assignedRoleId: assignedRole.id, assignedRole, user: { email: 'locked@example.com' } },
        { id: 'm-free', userId: 'u2', assignedRoleId: assignedRole.id, assignedRole, user: { email: 'free@someoneelse.example' } },
      ],
      meta: { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 },
    });

    const result = await service.getOrganizationMemberships({ page: 1, pageSize: 20 });

    expect(context.requirePermission).toHaveBeenCalledWith('member', 'read');
    expect(result.data.map((m: { roleLockedByIdp: boolean }) => m.roleLockedByIdp)).toEqual([true, false]);
  });

  it('names a private-catalog assigned role in member projections and hides its id', async () => {
    const hiddenRole = {
      ...assignedRole,
      id: 'role-local-admin',
      name: 'Local Admin',
      rolePermissions: [{ permission: { resource: 'admin.users', action: 'read' } }],
    };
    const { service } = build({
      id: 'member-1',
      userId: 'target',
      organizationId: 'org-1',
      role: OrganizationMembershipRole.Member,
      assignedRoleId: hiddenRole.id,
      assignedRole: hiddenRole,
      user: { email: 'target@example.com' },
    });

    await expect(
      service.updateOrganizationMembershipRole('member-1', { role: OrganizationMembershipRole.Admin }),
    ).resolves.toMatchObject({ role: 'Local Admin', assignedRoleId: null });
  });

  describe('setDefaultOrganization', () => {
    it('refuses an API key identity with 403 and writes nothing', async () => {
      const { service, repo, context, prisma } = build();
      Object.assign(context, { identity: { authType: AuthType.ApiKey } });

      await expect(service.setDefaultOrganization('actor', 'org-2')).rejects.toMatchObject({
        status: HttpStatus.FORBIDDEN,
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(repo.setDefaultOrganization).not.toHaveBeenCalled();
    });

    it('still switches the org for a session identity', async () => {
      const { service, repo, context } = build();
      Object.assign(context, { identity: { authType: AuthType.Session } });
      repo.setDefaultOrganization.mockResolvedValue({
        member: { id: 'member-2', userId: 'actor', organizationId: 'org-2', isDefaultOrg: true, assignedRole },
        previousOrganizationId: 'org-1',
      });

      await expect(service.setDefaultOrganization('actor', 'org-2')).resolves.toMatchObject({
        organizationId: 'org-2',
      });
    });

    it('switches the org, writes an audit event tagged with the from/to orgs, and returns the projection', async () => {
      const { service, repo, eventLog, tx } = build();
      repo.setDefaultOrganization.mockResolvedValue({
        member: {
          id: 'member-2',
          userId: 'actor',
          organizationId: 'org-2',
          isDefaultOrg: true,
          assignedRole,
        },
        previousOrganizationId: 'org-1',
        changed: true,
      });

      const result = await service.setDefaultOrganization('actor', 'org-2');

      expect(repo.setDefaultOrganization).toHaveBeenCalledWith('actor', 'org-2', tx);
      expect(eventLog.recordInTransaction).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          organizationId: 'org-1',
          actionKey: 'member.default-organization-changed',
          resource: 'member',
          action: 'default-organization-changed',
          targetId: 'member-2',
          targetLabel: 'actor@example.com',
          metadata: { userId: 'actor', fromOrganizationId: 'org-1', toOrganizationId: 'org-2' },
        }),
      );
      expect(result).toMatchObject({ userId: 'actor', organizationId: 'org-2', isDefaultOrg: true });
    });

    it('reads the previous-default org from the repository result, not the session active org', async () => {
      const { service, repo, eventLog, tx } = build();
      repo.setDefaultOrganization.mockResolvedValue({
        member: {
          id: 'member-2',
          userId: 'actor',
          organizationId: 'org-2',
          isDefaultOrg: true,
          assignedRole,
        },
        previousOrganizationId: 'org-9',
        changed: true,
      });

      await service.setDefaultOrganization('actor', 'org-2');

      expect(eventLog.recordInTransaction).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          metadata: { userId: 'actor', fromOrganizationId: 'org-9', toOrganizationId: 'org-2' },
        }),
      );
    });

    it('records a null fromOrganizationId when the repository reports no previous default', async () => {
      const { service, repo, eventLog, tx } = build();
      repo.setDefaultOrganization.mockResolvedValue({
        member: {
          id: 'member-2',
          userId: 'actor',
          organizationId: 'org-2',
          isDefaultOrg: true,
          assignedRole,
        },
        previousOrganizationId: null,
        changed: true,
      });

      await service.setDefaultOrganization('actor', 'org-2');

      expect(eventLog.recordInTransaction).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          metadata: { userId: 'actor', fromOrganizationId: null, toOrganizationId: 'org-2' },
        }),
      );
    });

    it('writes no event and returns the same projection when the organization already is the default', async () => {
      const { service, repo, eventLog } = build();
      repo.setDefaultOrganization.mockResolvedValue({
        member: {
          id: 'member-2',
          userId: 'actor',
          organizationId: 'org-2',
          isDefaultOrg: true,
          assignedRole,
        },
        previousOrganizationId: 'org-2',
        changed: false,
      });

      const result = await service.setDefaultOrganization('actor', 'org-2');

      expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
      expect(result).toEqual({ userId: 'actor', organizationId: 'org-2', role: assignedRole.name, isDefaultOrg: true });
    });

    it('writes an event when the repository reports a change although the previous holder is the target', async () => {
      const { service, repo, eventLog } = build();
      repo.setDefaultOrganization.mockResolvedValue({
        member: {
          id: 'member-2',
          userId: 'actor',
          organizationId: 'org-2',
          isDefaultOrg: true,
          assignedRole,
        },
        previousOrganizationId: 'org-2',
        changed: true,
      });

      await service.setDefaultOrganization('actor', 'org-2');

      expect(eventLog.recordInTransaction).toHaveBeenCalledTimes(1);
    });

    it('throws 404 and writes no event when the target membership does not exist', async () => {
      const { service, repo, eventLog } = build();
      repo.setDefaultOrganization.mockResolvedValue(null);

      await expect(service.setDefaultOrganization('actor', 'org-404')).rejects.toMatchObject({
        status: HttpStatus.NOT_FOUND,
      });
      expect(eventLog.recordInTransaction).not.toHaveBeenCalled();
    });
  });
});
