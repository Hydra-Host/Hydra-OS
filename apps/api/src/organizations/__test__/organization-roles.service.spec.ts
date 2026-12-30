import { ForbiddenException } from '@nestjs/common';
import { type RbacConfig, RbacResolverService, RbacService } from '@repo/auth/rbac';
import { AuthType } from 'src/auth/identity-context';
import { describe, expect, it, vi } from 'vitest';

import { OrganizationRolesService } from '../organization-roles.service';

function build(authType: AuthType, ownerCapable = true) {
  const context = {
    organizationId: 'org-1',
    userId: 'actor',
    permissions: new Set(['organization:manage-owners']),
    isOperatorAudience: false,
    requireIdentity: { authType },
    buildAuditPayload: vi.fn().mockReturnValue({
      triggeredBy: 'actor',
      triggeredByEmail: 'actor@example.com',
      organizationId: 'org-1',
    }),
    requestId: 'req-1',
    actorFields: vi.fn().mockReturnValue({
      actorType: 'UI',
      actorId: 'actor',
      actorLabel: 'actor@example.com',
      apiKeyId: null,
      apiKeyLabel: null,
    }),
    requestFields: vi.fn().mockReturnValue({
      method: 'POST',
      path: '/api/v1/organizations/roles',
      ipAddress: '203.0.113.9',
      userAgent: 'vitest',
    }),
    finalizeIntents: vi.fn(),
    pushIntent: vi.fn().mockReturnValue('intent-1'),
    requirePermission: vi.fn(),
  };
  const rbac = {
    isOwnerCapable: vi.fn().mockReturnValue(ownerCapable),
    grantOwnerAccess: vi.fn().mockResolvedValue({}),
    revokeOwnerAccess: vi.fn().mockResolvedValue({}),
    transferOwnership: vi.fn().mockResolvedValue({}),
    assignRoleToMember: vi.fn().mockResolvedValue({}),
    listAllPermissions: vi.fn().mockReturnValue([]),
    listOrganizationRoles: vi.fn().mockResolvedValue([]),
    getRoleById: vi.fn().mockResolvedValue(null),
  };
  const logger = { log: vi.fn() };
  const eventLog = { recordInTransaction: vi.fn().mockResolvedValue(undefined) };
  const prisma = { member: { findUnique: vi.fn().mockResolvedValue(null) } };
  const ssoRepository = { findLockGateInfo: vi.fn().mockResolvedValue(null) };
  const service = new OrganizationRolesService(
    context as never,
    rbac as never,
    eventLog as never,
    logger as never,
    prisma as never,
    ssoRepository as never,
  );
  return { service, context, rbac, logger, eventLog, prisma, ssoRepository };
}

describe('OrganizationRolesService owner-management gates', () => {
  it('rejects API-key auth even when the key carries the reserved permission', async () => {
    const { service, rbac } = build(AuthType.ApiKey);
    await expect(service.grantOwnerAccess('member-1', 'owner-role')).rejects.toThrow(ForbiddenException);
    expect(rbac.grantOwnerAccess).not.toHaveBeenCalled();
  });

  it('rejects a session that is not full-catalog owner-capable', async () => {
    const { service, rbac } = build(AuthType.Session, false);
    await expect(service.revokeOwnerAccess('member-1', 'reader-role')).rejects.toThrow(ForbiddenException);
    expect(rbac.revokeOwnerAccess).not.toHaveBeenCalled();
  });

  it('logs a structured audit payload after grant, revoke, and transfer', async () => {
    const { service, context, logger } = build(AuthType.Session);
    await service.grantOwnerAccess('member-1', 'owner-role');
    await service.revokeOwnerAccess('member-1', 'reader-role');
    await service.transferOwnership({
      sourceMemberId: 'source',
      recipientMemberId: 'recipient',
      ownerRoleId: 'owner-role',
      sourceReplacementRoleId: 'reader-role',
    });
    expect(context.buildAuditPayload).toHaveBeenCalledTimes(3);
    expect(logger.log).toHaveBeenCalledTimes(3);
    for (const [message] of logger.log.mock.calls) {
      expect(() => JSON.parse(message)).not.toThrow();
    }
  });
});

describe('OrganizationRolesService reads', () => {
  it('requires member:read before listing roles and reading one by id', async () => {
    const { service, context, rbac } = build(AuthType.Session);

    await service.list();
    await service.getById('role-1');

    expect(context.requirePermission).toHaveBeenCalledTimes(2);
    expect(context.requirePermission).toHaveBeenNthCalledWith(1, 'member', 'read');
    expect(context.requirePermission).toHaveBeenNthCalledWith(2, 'member', 'read');
    expect(rbac.listOrganizationRoles).toHaveBeenCalledWith('org-1');
    expect(rbac.getRoleById).toHaveBeenCalledWith('role-1', 'org-1');
  });

  it('does not read roles when member:read is missing', () => {
    const { service, context, rbac } = build(AuthType.Session);
    context.requirePermission.mockImplementation(() => {
      throw new ForbiddenException('Missing permission: member:read');
    });

    expect(() => service.list()).toThrow(ForbiddenException);
    expect(() => service.getById('role-1')).toThrow(ForbiddenException);
    expect(rbac.listOrganizationRoles).not.toHaveBeenCalled();
    expect(rbac.getRoleById).not.toHaveBeenCalled();
  });

  it('lists the permission catalog without a permission check', () => {
    const { service, context } = build(AuthType.Session);

    service.listPermissions();

    expect(context.requirePermission).not.toHaveBeenCalled();
  });
});

describe('OrganizationRolesService permission scope', () => {
  it('lists permissions for the audience of the request', () => {
    const { service, context, rbac } = build(AuthType.Session);

    service.listPermissions();
    context.isOperatorAudience = true;
    service.listPermissions();

    expect(rbac.listAllPermissions).toHaveBeenNthCalledWith(1, { operatorAudience: false });
    expect(rbac.listAllPermissions).toHaveBeenNthCalledWith(2, { operatorAudience: true });
  });

  it('rejects a custom role with a key the tenant actor does not hold', async () => {
    const rbacPrisma = { organizationMemberRole: { findUnique: vi.fn().mockResolvedValue(null) } };
    const rbacService = new RbacService(rbacPrisma as never, {
      permissions: [
        { resource: 'member', action: 'change-role', description: '', audit: 'mutating' },
        { resource: 'scope-probe', action: 'read', description: '', audit: 'read-only', scope: 'operator' },
        { resource: 'scope-probe', action: 'list', description: '', audit: 'read-only' },
      ],
      systemRoles: [],
    });
    const { context, eventLog, logger, prisma, ssoRepository } = build(AuthType.Session);
    context.permissions = new Set(['member:change-role', 'scope-probe:list']);
    const service = new OrganizationRolesService(
      context as never,
      rbacService,
      eventLog as never,
      logger as never,
      prisma as never,
      ssoRepository as never,
    );

    const attempt = service.createCustom({ name: 'Probe', slug: 'probe', permissions: ['scope-probe:read'] });

    await expect(attempt).rejects.toThrow(ForbiddenException);
    await expect(attempt).rejects.toThrow('Cannot grant permissions you do not hold: scope-probe:read');
  });
});

describe('OrganizationRolesService operator-scope key of a resolved actor', () => {
  const SCOPE_CONFIG: RbacConfig = {
    permissions: [
      { resource: 'member', action: 'change-role', description: '', audit: 'mutating' },
      { resource: 'scope-probe', action: 'read', description: '', audit: 'read-only', scope: 'operator' },
      { resource: 'scope-probe', action: 'list', description: '', audit: 'read-only' },
    ],
    systemRoles: [],
  };
  const OWNER_ROLE_ROWS = ['member:change-role', 'scope-probe:list'];
  const PROBE_ROLE = { name: 'Probe', slug: 'probe', permissions: ['scope-probe:read'] };

  async function buildForActor(roleKeys: string[], operatorAudience: boolean) {
    const resolver = new RbacResolverService(
      {
        rolePermission: {
          findMany: vi.fn().mockResolvedValue(
            roleKeys.map((key) => {
              const [resource, action] = key.split(':');
              return { permission: { resource, action } };
            }),
          ),
        },
      } as never,
      SCOPE_CONFIG,
    );
    const create = vi.fn().mockResolvedValue({
      id: 'role-new',
      rolePermissions: [{ permission: { resource: 'scope-probe', action: 'read' } }],
    });
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(0),
      organizationMemberRole: {
        count: vi.fn().mockResolvedValue(0),
        findFirst: vi.fn().mockResolvedValue(null),
        create,
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: 'role-new',
          rolePermissions: [{ permission: { resource: 'scope-probe', action: 'read' } }],
        }),
      },
    };
    const rbacPrisma = {
      organizationMemberRole: { findUnique: vi.fn().mockResolvedValue(null) },
      permission: {
        findMany: vi.fn(async ({ where }: { where: { OR: { resource: string; action: string }[] } }) =>
          where.OR.map(({ resource, action }) => ({ id: `perm-${resource}-${action}`, resource, action })),
        ),
      },
      $transaction: vi.fn((fn: (client: typeof tx) => unknown) => fn(tx)),
    };
    const { context, eventLog, logger, prisma, ssoRepository } = build(AuthType.Session);
    context.isOperatorAudience = operatorAudience;
    context.permissions = await resolver.resolveEffectivePermissions('actor-role', { operatorAudience });
    const service = new OrganizationRolesService(
      context as never,
      new RbacService(rbacPrisma as never, SCOPE_CONFIG),
      eventLog as never,
      logger as never,
      prisma as never,
      ssoRepository as never,
    );
    return { service, create };
  }

  it('rejects the key for an owner-capable actor outside the operator audience', async () => {
    const { service, create } = await buildForActor(OWNER_ROLE_ROWS, false);

    const attempt = service.createCustom(PROBE_ROLE);

    await expect(attempt).rejects.toThrow(ForbiddenException);
    await expect(attempt).rejects.toThrow('Cannot grant permissions you do not hold: scope-probe:read');
    expect(create).not.toHaveBeenCalled();
  });

  it('creates the role for an owner-capable actor in the operator audience', async () => {
    const { service, create } = await buildForActor(OWNER_ROLE_ROWS, true);

    await expect(service.createCustom(PROBE_ROLE)).resolves.toMatchObject({ id: 'role-new', isOwnerCapable: false });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          slug: 'probe',
          rolePermissions: { create: [{ permissionId: 'perm-scope-probe-read' }] },
        }),
      }),
    );
  });

  it('rejects the key for an operator-audience actor whose role is not owner-capable', async () => {
    const { service, create } = await buildForActor(['member:change-role'], true);

    const attempt = service.createCustom(PROBE_ROLE);

    await expect(attempt).rejects.toThrow(ForbiddenException);
    await expect(attempt).rejects.toThrow('Cannot grant permissions you do not hold: scope-probe:read');
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps a tenant-scope key grantable by the same owner-capable actor in each audience', async () => {
    for (const operatorAudience of [false, true]) {
      const { service, create } = await buildForActor(OWNER_ROLE_ROWS, operatorAudience);

      await expect(
        service.createCustom({ name: 'Lister', slug: 'lister', permissions: ['scope-probe:list'] }),
      ).resolves.toMatchObject({ id: 'role-new' });
      expect(create).toHaveBeenCalledTimes(1);
    }
  });
});

describe('OrganizationRolesService SSO role lock', () => {
  it("rejects assignToMember when the member's role is managed by the organization's IdP role mapping", async () => {
    const { service, rbac, prisma, ssoRepository } = build(AuthType.Session);
    prisma.member.findUnique.mockResolvedValue({ user: { email: 'person@acme.com' } });
    ssoRepository.findLockGateInfo.mockResolvedValue({
      domain: 'acme.com',
      exactDomain: false,
      enabled: true,
      rolesClaimName: 'roles',
      roleMappingCount: 1,
    });

    await expect(service.assignToMember('member-1', 'role-2')).rejects.toThrow(
      "This member's role is managed by the organization's identity provider role mapping and must be changed there",
    );
    expect(rbac.assignRoleToMember).not.toHaveBeenCalled();
  });

  it('allows assignToMember when no SSO provider locks the role', async () => {
    const { service, rbac, prisma } = build(AuthType.Session);
    prisma.member.findUnique.mockResolvedValue({ userId: 'target', user: { email: 'person@acme.com' } });
    rbac.assignRoleToMember.mockResolvedValue({ id: 'member-1' });

    await service.assignToMember('member-1', 'role-2');

    expect(rbac.assignRoleToMember).toHaveBeenCalledWith(
      'org-1',
      'member-1',
      'role-2',
      { userId: 'actor', permissions: expect.any(Set) },
      expect.any(Function),
    );
  });
});
