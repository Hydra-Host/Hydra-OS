import { ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import { API_KEY_EMPTY_PERMISSIONS_CREATE_MESSAGE, API_KEY_EMPTY_PERMISSIONS_UPDATE_MESSAGE } from '@repo/api-client';
import { type PermissionDefinition, RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole, UserKind } from '@repo/database';
import { AuthType } from 'src/auth/identity-context';
import { ssoStaffRuleFor } from 'src/common/authz/__test__/staff-rule-test-helpers';
import {
  type AudienceFacts,
  OperatorAudienceService,
  type OperatorScopeGrant,
} from 'src/common/authz/operator-audience';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { NoStaffPolicy, type StaffPolicy } from 'src/common/authz/staff-policy';
import { describe, expect, it, type Mock, vi } from 'vitest';
import type { ContextService } from '../../../common/context/context.service';
import { SERVICE_USER_SESSION_REQUIRED_MESSAGE } from '../../service-users/service-user-manage-session';
import { OrganizationApiKeysService } from '../organization-api-keys.service';

vi.mock('@hydrahost/plugins-config', async (importOriginal) => {
  const { withOperatorScopeFixture } = await import('../../../../test/support/operator-scope-fixture');
  return withOperatorScopeFixture(await importOriginal<typeof import('@hydrahost/plugins-config')>());
});

const { Admin, Member } = OrganizationMembershipRole;
const ORGANIZATION = { id: 'org-1', isInstanceOperator: false };

interface AudienceSetup {
  caller?: boolean;
  key?: boolean;
  resolver?: Pick<RbacResolverService, 'resolveEffectivePermissions'>;
  service?: OperatorAudienceService;
  organization?: { id: string; isInstanceOperator: boolean };
  onStaffHost?: boolean;
}

async function expectHttpStatus(p: Promise<unknown>, status: HttpStatus): Promise<void> {
  await p.then(
    () => {
      throw new Error(`expected the call to reject with HTTP ${status}, but it resolved`);
    },
    (err: unknown) => {
      if (!(err instanceof HttpException)) throw err;
      expect(err.getStatus()).toBe(status);
    },
  );
}

function build(
  callerRole: OrganizationMembershipRole,
  actorPermissions: string[] = [],
  ownerPermissions: string[] = actorPermissions,
  authType: AuthType = AuthType.Session,
  audience: AudienceSetup = {},
) {
  const createApiKey = vi.fn().mockResolvedValue({
    id: 'key-1',
    name: 'key',
    referenceId: 'u1',
    enabled: true,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    requestCount: 0,
    metadata: null,
  });
  const deleteApiKey = vi.fn().mockResolvedValue({ success: true });
  const updateApiKey = vi.fn().mockResolvedValue({});
  const pushIntent = vi.fn(() => 'intent-1');
  const finalizeIntents = vi.fn();

  const ctx = {
    role: callerRole,
    organizationId: 'org-1',
    organization: audience.organization ?? ORGANIZATION,
    onStaffHost: audience.onStaffHost ?? false,
    isOperatorAudience: audience.caller ?? false,
    userId: 'u1',
    user: { name: 'A', email: 'a@example.com' },
    permissions: new Set(actorPermissions),
    requireIdentity: { authType },
    hasPermission: vi.fn((resource: string, action: string) => actorPermissions.includes(`${resource}:${action}`)),
    requirePermission: vi.fn((resource: string, action: string) => {
      if (authType === AuthType.ApiKey) {
        if (!actorPermissions.includes(`${resource}:${action}`)) {
          throw new ForbiddenException('You do not have permission to perform this action');
        }
        return 'intent-1';
      }
      if (callerRole === Member && action !== 'create' && action !== 'read')
        throw new ForbiddenException(`missing ${resource}:${action}`);
    }),
    buildAuditPayload: vi.fn(() => ({ triggeredBy: 'u1', triggeredByEmail: 'a@example.com', organizationId: 'org-1' })),
    pushIntent,
    finalizeIntents,
    requestId: 'req-1',
    actorFields: vi.fn(() => ({
      actorType: 'UI',
      actorId: 'u1',
      actorLabel: 'a@example.com',
      apiKeyId: null,
      apiKeyLabel: null,
    })),
    requestFields: vi.fn(() => ({ method: 'POST', path: '/api/v1/api-keys', ipAddress: null, userAgent: null })),
  } as unknown as ContextService;

  const apiKey = {
    update: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
    findUnique: vi.fn().mockResolvedValue({ id: 'key-1', organizationId: 'org-1', user: { kind: UserKind.Human } }),
    findMany: vi.fn().mockResolvedValue([]),
    count: vi.fn().mockResolvedValue(0),
  };
  const prisma = {
    apiKey,
    member: {
      findFirst: vi.fn().mockResolvedValue({ assignedRoleId: 'owner-role' }),
      findUnique: vi.fn().mockResolvedValue(assignedRole(callerRole, ['api-key:create'])),
    },
    $transaction: vi.fn((fn: (tx: { apiKey: typeof apiKey }) => unknown) => fn({ apiKey })),
  };
  const authClient = { api: { createApiKey, deleteApiKey, updateApiKey } };
  const rbacResolver = {
    resolveEffectivePermissions: audience.resolver
      ? vi.fn(audience.resolver.resolveEffectivePermissions.bind(audience.resolver))
      : vi.fn().mockResolvedValue(new Set(ownerPermissions)),
  };
  const operatorAudience = {
    resolvesOperatorScope: vi.fn((facts: AudienceFacts, granted: OperatorScopeGrant) =>
      audience.service ? audience.service.resolvesOperatorScope(facts, granted) : (audience.key ?? false),
    ),
  };

  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const eventLog = { record: vi.fn().mockResolvedValue(undefined), recordInTransaction: vi.fn().mockResolvedValue(undefined) };

  const service = new OrganizationApiKeysService(
    ctx,
    prisma as never,
    authClient as never,
    rbacResolver as never,
    operatorAudience,
    eventLog as never,
    logger as never,
  );
  return {
    service,
    resolvesOperatorScope: operatorAudience.resolvesOperatorScope,
    pushIntent,
    finalizeIntents,
    createApiKey,
    updateApiKey,
    findFirst: prisma.apiKey.findUnique,
    resolveEffectivePermissions: rbacResolver.resolveEffectivePermissions,
    prismaDelete: prisma.apiKey.delete,
    prismaUpdate: prisma.apiKey.update,
    eventLogRecord: eventLog.record,
    findMany: prisma.apiKey.findMany,
    count: prisma.apiKey.count,
    memberFindUnique: prisma.member.findUnique,
    logger,
  };
}

function assignedRole(name: string, keys: string[]) {
  return {
    assignedRole: {
      name,
      rolePermissions: keys.map((key) => {
        const [resource, action] = key.split(':');
        return { permission: { resource, action } };
      }),
    },
  };
}

describe('OrganizationApiKeysService role enforcement', () => {
  it('allows a Member creating an API key', async () => {
    const { service, createApiKey } = build(Member, ['device:read']);
    await expect(service.createApiKey({}, { name: 'key' })).resolves.toBeDefined();
    expect(createApiKey).toHaveBeenCalled();
  });

  it('allows an Admin creating an API key', async () => {
    const { service, createApiKey } = build(Admin, ['device:read']);
    await expect(service.createApiKey({}, { name: 'key' })).resolves.toBeDefined();
    expect(createApiKey).toHaveBeenCalled();
  });

  it('audits key creation with the id but NEVER the plaintext key', async () => {
    const { service, createApiKey, logger } = build(Admin, ['device:read']);
    createApiKey.mockResolvedValueOnce({
      id: 'key-audit',
      name: 'ci',
      referenceId: 'u1',
      enabled: true,
      expiresAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      requestCount: 0,
      metadata: null,
      key: 'brk_PLAINTEXT_SECRET',
    });
    await service.createApiKey({}, { name: 'ci' });
    const logged = logger.log.mock.calls.map((c: unknown[]) => String(c[0])).join('\n');
    expect(logged).toContain('key-audit');
    expect(logged).not.toContain('brk_PLAINTEXT_SECRET');
  });

  it('rejects a Member deleting an API key', async () => {
    const { service, prismaDelete } = build(Member);
    await expect(service.deleteApiKey('key-1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prismaDelete).not.toHaveBeenCalled();
  });

  it('allows an Admin deleting an API key and audits the deleted id', async () => {
    const { service, prismaDelete, logger } = build(Admin);
    await expect(service.deleteApiKey('key-1')).resolves.toEqual({ success: true });
    expect(prismaDelete).toHaveBeenCalledWith({ where: { id: 'key-1' } });
    expect(logger.log.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')).toContain('key-1');
  });
});

describe('OrganizationApiKeysService.createApiKey role (same rule as the reads)', () => {
  it('reports the name of an assigned role that is operator-scope only', async () => {
    const { service, memberFindUnique } = build(Admin, ['api-key:create']);
    memberFindUnique.mockResolvedValueOnce(assignedRole('ops-admin', ['admin.users:read']));
    const result = await service.createApiKey({}, { name: 'k' });
    expect(result.role).toBe('ops-admin');
    expect(memberFindUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId_organizationId: { userId: 'u1', organizationId: 'org-1' } } }),
    );
  });

  it('reports the owner\'s current assigned role, not the stale legacy enum, after a role change', async () => {
    const { service, memberFindUnique } = build(Member, ['api-key:create']);
    memberFindUnique.mockResolvedValueOnce(assignedRole('Admin', ['api-key:create']));
    const result = await service.createApiKey({}, { name: 'k' });
    expect(result.role).toBe('Admin');
  });
});

describe('OrganizationApiKeysService per-key permission cap (no self-escalation)', () => {
  it('rejects granting a key a permission the creator does not hold', async () => {
    const { service, createApiKey } = build(Admin, ['device:read']);
    await expect(
      service.createApiKey({}, { name: 'k', permissions: ['device:read', 'device-secret:access'] }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it('stores requested permissions as a resource→actions record when within the creator’s set', async () => {
    const { service, createApiKey } = build(Admin, ['device:read', 'device:power-control']);
    await service.createApiKey({}, { name: 'k', permissions: ['device:read', 'device:power-control'] });
    expect(createApiKey).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({ permissions: { device: ['read', 'power-control'] } }),
      }),
    );
  });

  it('omits stored scope when no permissions are requested', async () => {
    const { service, createApiKey } = build(Admin, ['device:read']);
    const result = await service.createApiKey({}, { name: 'k' });
    expect(createApiKey.mock.calls[0][0].body).not.toHaveProperty('permissions');
    expect(result.permissions).toBeNull();
  });

  it('rejects an empty selection instead of inheriting the creator’s whole permission set', async () => {
    const { service, createApiKey } = build(Admin, ['device:read']);
    const attempt = service.createApiKey({}, { name: 'k', permissions: [] });
    await expectHttpStatus(attempt, HttpStatus.BAD_REQUEST);
    await expect(attempt).rejects.toThrow(API_KEY_EMPTY_PERMISSIONS_CREATE_MESSAGE);
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it('converts public expiration milliseconds to Better Auth seconds exactly once', async () => {
    const { service, createApiKey } = build(Admin, ['device:read']);
    await service.createApiKey({}, { name: 'k', expiresIn: 86_400_000 });
    expect(createApiKey.mock.calls[0][0].body.expiresIn).toBe(86_400);
  });

  it('allows dynamic inheritance when the actor currently has no delegable permissions', async () => {
    const { service, createApiKey } = build(Admin, ['api-key:create', 'api-key:delete']);

    await service.createApiKey({}, { name: 'k' });
    expect(createApiKey.mock.calls[0][0].body).not.toHaveProperty('permissions');
  });
});

describe('OrganizationApiKeysService.updateApiKey (edit scope)', () => {
  const richRow = {
    id: 'key-1',
    organizationId: 'org-1',
    userId: 'other-user',
    name: 'k',
    start: null,
    prefix: null,
    enabled: true,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    requestCount: 0,
    remaining: null,
    lastRequest: null,
    metadata: null,
    permissions: null,
    user: { name: 'A', email: 'a@example.com', members: [] },
  };

  it('rejects a Member editing a key (no api-key:update)', async () => {
    const { service, updateApiKey } = build(Member, ['device:read']);
    await expect(service.updateApiKey('key-1', ['device:read'])).rejects.toBeInstanceOf(ForbiddenException);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('404s a key from another org before touching Better Auth', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, ['device:read']);
    findFirst.mockResolvedValueOnce(null);
    await expectHttpStatus(service.updateApiKey('key-other', ['device:read']), HttpStatus.NOT_FOUND);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('allows a cross-user manager to preserve owner permissions the manager does not hold', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, ['api-key:update'], ['device-secret:access']);
    findFirst.mockResolvedValue(richRow);
    await service.updateApiKey('key-1', ['device-secret:access']);
    expect(updateApiKey).toHaveBeenCalledWith({
      body: { keyId: 'key-1', userId: 'other-user', permissions: { 'device-secret': ['access'] } },
    });
  });

  it('rejects a cross-user scope wider than the key owner’s live permissions', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, ['api-key:update'], ['device:read']);
    findFirst.mockResolvedValue(richRow);
    await expect(service.updateApiKey('key-1', ['device-secret:access'])).rejects.toBeInstanceOf(ForbiddenException);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('rejects a scope wider than the key owner’s permissions after delegability checks pass', async () => {
    const { service, updateApiKey, findFirst, resolveEffectivePermissions } = build(
      Admin,
      ['api-key:update', 'device:power-control'],
      ['device:read'],
    );
    findFirst.mockResolvedValue(richRow);
    await expect(service.updateApiKey('key-1', ['device:power-control'])).rejects.toThrow(
      'Cannot grant permissions the key owner does not hold: device:power-control',
    );
    expect(resolveEffectivePermissions).toHaveBeenCalledWith('owner-role', { operatorAudience: false });
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('writes the new scope as a record when within the editor’s set', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, ['device:read', 'device:power-control']);
    findFirst.mockResolvedValue(richRow);
    await service.updateApiKey('key-1', ['device:read', 'device:power-control']);
    expect(updateApiKey).toHaveBeenCalledWith({
      body: { keyId: 'key-1', userId: 'other-user', permissions: { device: ['read', 'power-control'] } },
    });
  });

  it('restores dynamic inheritance when null is requested', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, ['device:read']);
    findFirst.mockResolvedValue(richRow);
    await service.updateApiKey('key-1', null);
    expect(updateApiKey).toHaveBeenCalledWith({
      body: { keyId: 'key-1', userId: 'other-user', permissions: {} },
    });
  });

  it('rejects an empty selection instead of inheriting the owner’s whole permission set', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, ['api-key:update'], ['device:read']);
    findFirst.mockResolvedValue(richRow);
    const attempt = service.updateApiKey('key-1', []);
    await expectHttpStatus(attempt, HttpStatus.BAD_REQUEST);
    await expect(attempt).rejects.toThrow(API_KEY_EMPTY_PERMISSIONS_UPDATE_MESSAGE);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('allows dynamic inheritance when the owner currently has no delegable permissions', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, ['device:read'], ['api-key:read']);
    findFirst.mockResolvedValue(richRow);

    await service.updateApiKey('key-1', null);
    expect(updateApiKey).toHaveBeenCalledWith({
      body: { keyId: 'key-1', userId: 'other-user', permissions: {} },
    });
  });
});

describe('OrganizationApiKeysService.updateApiKey on a service user key', () => {
  const ADMIN_ROLE_PERMISSIONS = [
    'device:read',
    'device-secret:access',
    'member:delete',
    'deployment:delete',
    'api-key:create',
    'api-key:update',
    'api-key:delete',
  ];
  const serviceUserKey = {
    id: 'key-1',
    organizationId: 'org-1',
    userId: 'svc-1',
    name: 'ci',
    start: null,
    prefix: null,
    enabled: true,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    requestCount: 0,
    remaining: null,
    lastRequest: null,
    metadata: null,
    permissions: '{"device":["read"]}',
    user: { kind: UserKind.Service, name: 'ci', email: 'service+svc-1@service-users.invalid', members: [] },
  };

  it('rejects switching a service user key to inherit, so it never mirrors the role’s api-key permissions', async () => {
    const { service, updateApiKey, findFirst } = build(
      Admin,
      ['service-user:manage', 'api-key:update', 'device:read'],
      ADMIN_ROLE_PERMISSIONS,
    );
    findFirst.mockResolvedValue(serviceUserKey);
    const attempt = service.updateApiKey('key-1', null);
    await expectHttpStatus(attempt, HttpStatus.BAD_REQUEST);
    await expect(attempt).rejects.toThrow("A service user's API key always has an explicit scope");
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('rejects a service user key switching itself to inherit, because its own API key is not a session', async () => {
    const { service, updateApiKey, findFirst } = build(
      Member,
      ['device:read'],
      ADMIN_ROLE_PERMISSIONS,
      AuthType.ApiKey,
    );
    findFirst.mockResolvedValue({ ...serviceUserKey, userId: 'u1' });
    await expectHttpStatus(service.updateApiKey('key-1', null), HttpStatus.FORBIDDEN);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('rejects a session manager who holds api-key:update but not service-user:manage', async () => {
    const { service, updateApiKey, findFirst } = build(
      Admin,
      ['api-key:update', 'device:read'],
      ADMIN_ROLE_PERMISSIONS,
    );
    findFirst.mockResolvedValue(serviceUserKey);
    await expectHttpStatus(service.updateApiKey('key-1', ['device:read']), HttpStatus.FORBIDDEN);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('caps a manager widening a service user key at the manager’s own permissions', async () => {
    const { service, updateApiKey, findFirst } = build(
      Admin,
      ['service-user:read', 'service-user:manage', 'api-key:read', 'api-key:update', 'device:read'],
      ADMIN_ROLE_PERMISSIONS,
    );
    findFirst.mockResolvedValue(serviceUserKey);
    await expect(
      service.updateApiKey('key-1', ['device-secret:access', 'member:delete', 'deployment:delete']),
    ).rejects.toThrow(
      'Cannot grant permissions you do not hold: device-secret:access, member:delete, deployment:delete',
    );
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('never grants api-key lifecycle permissions to a service user key, even when the manager holds them', async () => {
    const { service, updateApiKey, findFirst } = build(
      Admin,
      [...ADMIN_ROLE_PERMISSIONS, 'service-user:manage'],
      ADMIN_ROLE_PERMISSIONS,
    );
    findFirst.mockResolvedValue(serviceUserKey);
    await expect(service.updateApiKey('key-1', ['device:read', 'api-key:create'])).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('saves an explicit scope within the manager, the service user’s role and the delegable set', async () => {
    const { service, updateApiKey, findFirst } = build(
      Admin,
      ['service-user:manage', 'api-key:update', 'device:read', 'device-secret:access'],
      ADMIN_ROLE_PERMISSIONS,
    );
    findFirst.mockResolvedValue(serviceUserKey);
    await service.updateApiKey('key-1', ['device:read', 'device-secret:access']);
    expect(updateApiKey).toHaveBeenCalledWith({
      body: {
        keyId: 'key-1',
        userId: 'svc-1',
        permissions: { device: ['read'], 'device-secret': ['access'] },
      },
    });
  });
});

describe('OrganizationApiKeysService key owner audience', () => {
  const SCOPE_CATALOG: PermissionDefinition[] = [
    { resource: 'device', action: 'read', description: '', audit: 'read-only' },
    { resource: 'service-user', action: 'manage', description: '', audit: 'mutating' },
    { resource: 'scope-probe', action: 'read', description: '', audit: 'read-only', scope: 'operator' },
  ];
  const OWNER_CAPABLE_ROLE = ['device:read', 'service-user:manage'];
  const MANAGER = ['service-user:manage', 'api-key:update', 'device:read', 'scope-probe:read'];
  const keyRow = {
    id: 'key-1',
    organizationId: 'org-1',
    name: 'ci',
    start: null,
    prefix: null,
    enabled: true,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    requestCount: 0,
    remaining: null,
    lastRequest: null,
    metadata: null,
    permissions: '{"device":["read"]}',
  };
  const serviceUserKey = {
    ...keyRow,
    userId: 'svc-1',
    user: { kind: UserKind.Service, name: 'ci', email: 'service+svc-1@service-users.invalid', members: [] },
  };
  const ownKey = { ...keyRow, userId: 'u1', user: { kind: UserKind.Human, name: 'A', email: 'a@example.com', members: [] } };

  function resolverForRole(roleKeys: string[]) {
    const prisma = {
      rolePermission: {
        findMany: vi.fn().mockResolvedValue(
          roleKeys.map((key) => {
            const [resource, action] = key.split(':');
            return { permission: { resource, action } };
          }),
        ),
      },
    };
    return new RbacResolverService(prisma as never, { permissions: SCOPE_CATALOG, systemRoles: [] });
  }

  it('asks for the audience of the owner with the facts of an API key', async () => {
    const { service, findFirst, resolvesOperatorScope, resolveEffectivePermissions } = build(
      Admin,
      MANAGER,
      undefined,
      AuthType.Session,
      { caller: true, key: true, resolver: resolverForRole(['device:read', 'scope-probe:read']) },
    );
    findFirst.mockResolvedValue(serviceUserKey);

    await service.updateApiKey('key-1', ['device:read']);

    expect(resolvesOperatorScope).toHaveBeenCalledWith(
      {
        organization: ORGANIZATION,
        userId: 'svc-1',
        authType: AuthType.ApiKey,
        sessionProviderId: null,
        sessionCreatedAt: null,
        onStaffHost: false,
        staffRoleQualifies: false,
      },
      true,
    );
    expect(resolveEffectivePermissions).toHaveBeenCalledWith('owner-role', { operatorAudience: true });
  });

  it('asks for the audience of the key with the hostname of the request', async () => {
    const { service, findFirst, resolvesOperatorScope } = build(Admin, MANAGER, undefined, AuthType.Session, {
      caller: true,
      key: true,
      onStaffHost: true,
      resolver: resolverForRole(['device:read']),
    });
    findFirst.mockResolvedValue(serviceUserKey);

    await service.updateApiKey('key-1', ['device:read']);

    expect(resolvesOperatorScope).toHaveBeenCalledWith(
      expect.objectContaining({ authType: AuthType.ApiKey, onStaffHost: true }),
      true,
    );
  });

  describe('with a staff rule that accepts a session of the staff organization on the staff hostname', () => {
    const STAFF_ORGANIZATION = { id: 'org-1', isInstanceOperator: false };
    const staffRule = ssoStaffRuleFor(STAFF_ORGANIZATION.id);
    const EMPTY_STAFF_ORGANIZATION: StaffPolicy = { staffOrganizationId: () => '', isStaff: () => false };
    const staffSession = (resolver: RbacResolverService, organization = STAFF_ORGANIZATION): AudienceSetup => ({
      caller: true,
      onStaffHost: true,
      organization,
      service: new OperatorAudienceService(new DesignationOperatorPolicy(), staffRule),
      resolver,
    });

    it.each([
      ['a service user key', serviceUserKey],
      ['the own key of the staff member', ownKey],
    ])('grants the operator-scope key that the owner holds for %s of the staff organization', async (_, key) => {
      const { service, updateApiKey, findFirst } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue(key);

      await service.updateApiKey('key-1', ['scope-probe:read']);

      expect(updateApiKey).toHaveBeenCalledWith({
        body: { keyId: 'key-1', userId: key.userId, permissions: { 'scope-probe': ['read'] } },
      });
    });

    it('refuses the operator-scope key for a key of the staff organization whose owner does not hold it', async () => {
      const { service, updateApiKey, findFirst, resolveEffectivePermissions } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(['device:read'])),
      );
      findFirst.mockResolvedValue(serviceUserKey);

      await expect(service.updateApiKey('key-1', ['scope-probe:read'])).rejects.toThrow(
        'Cannot grant permissions the key owner does not hold: scope-probe:read',
      );
      expect(resolveEffectivePermissions).toHaveBeenCalledWith('owner-role', { operatorAudience: true });
      expect(updateApiKey).not.toHaveBeenCalled();
    });

    it.each([
      ['another organization is the staff organization', ssoStaffRuleFor('org-staff'), 'org-1'],
      ['no staff policy is bound', new NoStaffPolicy(), 'org-1'],
      ['the staff organization and the organization of the key are empty strings', EMPTY_STAFF_ORGANIZATION, ''],
    ])('refuses the operator-scope key for a key of an owner-capable role when %s', async (_, staffPolicy, id) => {
      const { service, updateApiKey, findFirst, resolveEffectivePermissions } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        {
          caller: true,
          onStaffHost: true,
          organization: { id, isInstanceOperator: false },
          service: new OperatorAudienceService(new DesignationOperatorPolicy(), staffPolicy),
          resolver: resolverForRole(OWNER_CAPABLE_ROLE),
        },
      );
      findFirst.mockResolvedValue(serviceUserKey);

      await expect(service.updateApiKey('key-1', ['scope-probe:read'])).rejects.toThrow(
        'Cannot grant permissions the key owner does not hold: scope-probe:read',
      );
      expect(resolveEffectivePermissions).toHaveBeenCalledWith('owner-role', { operatorAudience: false });
      expect(updateApiKey).not.toHaveBeenCalled();
    });

    it('keeps a tenant-scope key grantable for a service user key', async () => {
      const { service, updateApiKey, findFirst } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue(serviceUserKey);

      await service.updateApiKey('key-1', ['device:read']);

      expect(updateApiKey).toHaveBeenCalledWith({
        body: { keyId: 'key-1', userId: 'svc-1', permissions: { device: ['read'] } },
      });
    });

    it('mints a new own key of the staff member with the operator-scope key that the member holds', async () => {
      const { service, createApiKey } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );

      await service.createApiKey({}, { name: 'k', permissions: ['scope-probe:read'] });

      expect(createApiKey).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ permissions: { 'scope-probe': ['read'] } }) }),
      );
    });

    it('mints a new own key of the staff member with a tenant-scope key', async () => {
      const { service, createApiKey } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );

      await service.createApiKey({}, { name: 'k', permissions: ['device:read'] });

      expect(createApiKey).toHaveBeenCalledWith(
        expect.objectContaining({ body: expect.objectContaining({ permissions: { device: ['read'] } }) }),
      );
    });

    it('mints a new own key with an inherited scope and asks for no audience', async () => {
      const { service, createApiKey, resolvesOperatorScope, resolveEffectivePermissions } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );

      const result = await service.createApiKey({}, { name: 'k' });

      expect(result.permissions).toBeNull();
      expect(createApiKey.mock.calls[0][0].body).not.toHaveProperty('permissions');
      expect(resolvesOperatorScope).not.toHaveBeenCalled();
      expect(resolveEffectivePermissions).not.toHaveBeenCalled();
    });

    const otherMemberKey = {
      ...keyRow,
      userId: 'u2',
      user: { kind: UserKind.Human, name: 'B', email: 'b@example.com', members: [] },
    };
    const sessionThatIsNotStaff = (resolver: RbacResolverService): AudienceSetup => ({
      caller: false,
      onStaffHost: false,
      organization: STAFF_ORGANIZATION,
      service: new OperatorAudienceService(new DesignationOperatorPolicy(), staffRule),
      resolver,
    });

    it('stores the grant on a key that a staff session creates', async () => {
      const { service, prismaUpdate } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );

      await service.createApiKey({}, { name: 'k' });

      expect(prismaUpdate).toHaveBeenCalledWith({
        where: { id: 'key-1' },
        data: { organizationId: 'org-1', operatorScopeGranted: true },
      });
    });

    it('stores no grant on a key that a session of a staff member creates when the session is not staff', async () => {
      const { service, prismaUpdate } = build(
        Admin,
        ['api-key:create', 'device:read'],
        undefined,
        AuthType.Session,
        sessionThatIsNotStaff(resolverForRole(OWNER_CAPABLE_ROLE)),
      );

      await service.createApiKey({}, { name: 'k' });

      expect(prismaUpdate).toHaveBeenCalledWith({
        where: { id: 'key-1' },
        data: { organizationId: 'org-1', operatorScopeGranted: false },
      });
    });

    it('stores no grant when the request names one', async () => {
      const { service, createApiKey, prismaUpdate } = build(
        Admin,
        ['api-key:create', 'device:read'],
        undefined,
        AuthType.Session,
        sessionThatIsNotStaff(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      const body = { name: 'k', operatorScopeGranted: true };

      await service.createApiKey({}, body);

      expect(createApiKey.mock.calls[0][0].body).not.toHaveProperty('operatorScopeGranted');
      expect(prismaUpdate).toHaveBeenCalledWith({
        where: { id: 'key-1' },
        data: { organizationId: 'org-1', operatorScopeGranted: false },
      });
    });

    it('stores no grant on a key that an API key of the staff organization creates', async () => {
      const { service, prismaUpdate } = build(
        Admin,
        ['api-key:create', 'device:read', 'scope-probe:read'],
        undefined,
        AuthType.ApiKey,
        sessionThatIsNotStaff(resolverForRole(OWNER_CAPABLE_ROLE)),
      );

      await service.createApiKey({}, { name: 'k' });

      expect(prismaUpdate).toHaveBeenCalledWith({
        where: { id: 'key-1' },
        data: { organizationId: 'org-1', operatorScopeGranted: false },
      });
    });

    it('refuses the operator-scope key for a new key of a granted API key that holds it', async () => {
      const { service, createApiKey, resolveEffectivePermissions } = build(
        Admin,
        ['api-key:create', 'device:read', 'scope-probe:read'],
        undefined,
        AuthType.ApiKey,
        sessionThatIsNotStaff(resolverForRole(OWNER_CAPABLE_ROLE)),
      );

      await expect(service.createApiKey({}, { name: 'k', permissions: ['scope-probe:read'] })).rejects.toThrow(
        'Cannot grant permissions the key owner does not hold: scope-probe:read',
      );
      expect(resolveEffectivePermissions).toHaveBeenCalledWith('owner-role', { operatorAudience: false });
      expect(createApiKey).not.toHaveBeenCalled();
    });

    it('refuses the operator-scope key for the key of another member when the session is not staff', async () => {
      const { service, updateApiKey, findFirst, resolveEffectivePermissions } = build(
        Admin,
        ['api-key:update', 'device:read'],
        undefined,
        AuthType.Session,
        sessionThatIsNotStaff(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue(otherMemberKey);

      await expect(service.updateApiKey('key-1', ['scope-probe:read'])).rejects.toThrow(
        'Cannot grant permissions the key owner does not hold: scope-probe:read',
      );
      expect(resolveEffectivePermissions).toHaveBeenCalledWith('owner-role', { operatorAudience: false });
      expect(updateApiKey).not.toHaveBeenCalled();
    });

    it('clears the grant before the scope write when the session that changes the scope is not staff', async () => {
      const { service, updateApiKey, findFirst, prismaUpdate } = build(
        Admin,
        ['api-key:update', 'device:read'],
        undefined,
        AuthType.Session,
        sessionThatIsNotStaff(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue(otherMemberKey);

      await service.updateApiKey('key-1', ['device:read']);

      expect(prismaUpdate).toHaveBeenCalledTimes(1);
      expect(prismaUpdate).toHaveBeenCalledWith({ where: { id: 'key-1' }, data: { operatorScopeGranted: false } });
      expect(prismaUpdate.mock.invocationCallOrder[0]).toBeLessThan(updateApiKey.mock.invocationCallOrder[0]);
    });

    it('clears the grant when a session that is not staff restores the inherited scope', async () => {
      const { service, findFirst, prismaUpdate } = build(
        Admin,
        ['api-key:update', 'device:read'],
        undefined,
        AuthType.Session,
        sessionThatIsNotStaff(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue(otherMemberKey);

      await service.updateApiKey('key-1', null);

      expect(prismaUpdate).toHaveBeenCalledWith({ where: { id: 'key-1' }, data: { operatorScopeGranted: false } });
    });

    it('stores the grant after the scope write when a staff session changes the scope', async () => {
      const { service, updateApiKey, findFirst, prismaUpdate } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue(otherMemberKey);

      await service.updateApiKey('key-1', ['scope-probe:read']);

      expect(prismaUpdate).toHaveBeenCalledTimes(1);
      expect(prismaUpdate).toHaveBeenCalledWith({ where: { id: 'key-1' }, data: { operatorScopeGranted: true } });
      expect(updateApiKey.mock.invocationCallOrder[0]).toBeLessThan(prismaUpdate.mock.invocationCallOrder[0]);
    });

    it('records the scope change with the grant that the key keeps when the grant write of a staff session fails', async () => {
      const { service, findFirst, prismaUpdate, eventLogRecord } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue({ ...otherMemberKey, operatorScopeGranted: true });
      prismaUpdate.mockRejectedValue(new Error('database down'));

      await expect(service.updateApiKey('key-1', ['scope-probe:read'])).rejects.toThrow('database down');

      expect(eventLogRecord).toHaveBeenCalledTimes(1);
      expect(eventLogRecord.mock.calls[0][0].metadata).toEqual({
        scope: 'explicit',
        grantedKeys: ['scope-probe:read'],
        operatorScopeGranted: true,
      });
    });

    it('stores no grant when the scope write of a staff session fails', async () => {
      const { service, updateApiKey, findFirst, prismaUpdate } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue(otherMemberKey);
      updateApiKey.mockResolvedValue(null);

      await expectHttpStatus(service.updateApiKey('key-1', ['device:read']), HttpStatus.BAD_REQUEST);

      expect(prismaUpdate).not.toHaveBeenCalled();
    });

    it.each([
      ['returns nothing', (updateApiKey: Mock) => updateApiKey.mockResolvedValue(null), HttpStatus.BAD_REQUEST],
      ['rejects', (updateApiKey: Mock) => updateApiKey.mockRejectedValue(new Error('auth store down')), undefined],
    ])(
      'keeps the grant cleared and writes it once when the scope write of a session that is not staff %s',
      async (_case, fail, status) => {
        const { service, updateApiKey, findFirst, prismaUpdate, logger } = build(
          Admin,
          ['api-key:update', 'device:read'],
          undefined,
          AuthType.Session,
          sessionThatIsNotStaff(resolverForRole(OWNER_CAPABLE_ROLE)),
        );
        findFirst.mockResolvedValue({ ...otherMemberKey, operatorScopeGranted: true });
        fail(updateApiKey);

        const request = service.updateApiKey('key-1', ['device:read']);
        if (status === undefined) await expect(request).rejects.toThrow('auth store down');
        else await expectHttpStatus(request, status);

        expect(prismaUpdate).toHaveBeenCalledTimes(1);
        expect(prismaUpdate).toHaveBeenCalledWith({ where: { id: 'key-1' }, data: { operatorScopeGranted: false } });
        expect(prismaUpdate.mock.invocationCallOrder[0]).toBeLessThan(updateApiKey.mock.invocationCallOrder[0]);
        expect(logger.log).toHaveBeenCalledWith(expect.stringContaining('operator scope grant true -> false id=key-1'));
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining('operator scope grant stays cleared after a failed scope write id=key-1 org=org-1'),
        );
      },
    );

    it('logs no cleared grant when the scope write of a staff session rejects', async () => {
      const { service, updateApiKey, findFirst, prismaUpdate, logger } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue(otherMemberKey);
      updateApiKey.mockRejectedValue(new Error('auth store down'));

      await expect(service.updateApiKey('key-1', ['device:read'])).rejects.toThrow('auth store down');

      expect(prismaUpdate).not.toHaveBeenCalled();
      expect(logger.warn).not.toHaveBeenCalled();
    });

    it('logs the grant change with the actor when a staff session changes the scope', async () => {
      const { service, findFirst, logger, eventLogRecord } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE)),
      );
      findFirst.mockResolvedValue({ ...otherMemberKey, operatorScopeGranted: false });

      await service.updateApiKey('key-1', ['scope-probe:read']);

      expect(logger.log).toHaveBeenCalledWith(
        'API key operator scope grant false -> true id=key-1 org=org-1 | actor=a@example.com (u1)',
      );
      expect(eventLogRecord.mock.calls[0][0].metadata).toEqual({
        scope: 'explicit',
        grantedKeys: ['scope-probe:read'],
        operatorScopeGranted: true,
      });
    });

    it('gives the operator-scope key to a key of the instance operator organization, where the staff rule is not asked', async () => {
      const { service, updateApiKey, findFirst } = build(
        Admin,
        MANAGER,
        undefined,
        AuthType.Session,
        staffSession(resolverForRole(OWNER_CAPABLE_ROLE), { id: 'org-1', isInstanceOperator: true }),
      );
      findFirst.mockResolvedValue(serviceUserKey);

      await service.updateApiKey('key-1', ['scope-probe:read']);

      expect(updateApiKey).toHaveBeenCalledWith({
        body: { keyId: 'key-1', userId: 'svc-1', permissions: { 'scope-probe': ['read'] } },
      });
    });
  });

  it('gives a service user key an operator-scope key that its role holds, in the operator audience', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, MANAGER, undefined, AuthType.Session, {
      caller: true,
      key: true,
      resolver: resolverForRole(['device:read', 'scope-probe:read']),
    });
    findFirst.mockResolvedValue(serviceUserKey);

    await service.updateApiKey('key-1', ['device:read', 'scope-probe:read']);

    expect(updateApiKey).toHaveBeenCalledWith({
      body: { keyId: 'key-1', userId: 'svc-1', permissions: { device: ['read'], 'scope-probe': ['read'] } },
    });
  });

  it('gives a service user key the operator-scope key when its role is owner-capable and has no row for it', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, MANAGER, undefined, AuthType.Session, {
      caller: true,
      key: true,
      resolver: resolverForRole(OWNER_CAPABLE_ROLE),
    });
    findFirst.mockResolvedValue(serviceUserKey);

    await service.updateApiKey('key-1', ['scope-probe:read']);

    expect(updateApiKey).toHaveBeenCalledWith({
      body: { keyId: 'key-1', userId: 'svc-1', permissions: { 'scope-probe': ['read'] } },
    });
  });

  it('refuses the operator-scope key for a service user key of a role that is not owner-capable and has no row for it', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, MANAGER, undefined, AuthType.Session, {
      caller: true,
      key: true,
      resolver: resolverForRole(['device:read']),
    });
    findFirst.mockResolvedValue(serviceUserKey);

    await expect(service.updateApiKey('key-1', ['scope-probe:read'])).rejects.toThrow(
      'Cannot grant permissions the key owner does not hold: scope-probe:read',
    );
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it.each([
    ['a role that holds the key as a row', ['device:read', 'scope-probe:read']],
    ['an owner-capable role', OWNER_CAPABLE_ROLE],
  ])('refuses the operator-scope key for a service user key outside the operator audience, with %s', async (_, role) => {
    const { service, updateApiKey, findFirst, resolveEffectivePermissions } = build(
      Admin,
      MANAGER,
      undefined,
      AuthType.Session,
      { caller: true, key: false, resolver: resolverForRole(role) },
    );
    findFirst.mockResolvedValue(serviceUserKey);

    await expect(service.updateApiKey('key-1', ['scope-probe:read'])).rejects.toThrow(
      'Cannot grant permissions the key owner does not hold: scope-probe:read',
    );
    expect(resolveEffectivePermissions).toHaveBeenCalledWith('owner-role', { operatorAudience: false });
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('keeps a tenant-scope key of a service user key the same in each audience', async () => {
    for (const key of [true, false]) {
      const { service, updateApiKey, findFirst } = build(Admin, MANAGER, undefined, AuthType.Session, {
        caller: key,
        key,
        resolver: resolverForRole(['device:read']),
      });
      findFirst.mockResolvedValue(serviceUserKey);

      await service.updateApiKey('key-1', ['device:read']);

      expect(updateApiKey).toHaveBeenCalledWith({
        body: { keyId: 'key-1', userId: 'svc-1', permissions: { device: ['read'] } },
      });
    }
  });

  it('caps the caller’s own key at the audience of the key when the session of the caller exceeds it', async () => {
    const { service, updateApiKey, findFirst } = build(Admin, MANAGER, undefined, AuthType.Session, {
      caller: true,
      key: false,
      resolver: resolverForRole(OWNER_CAPABLE_ROLE),
    });
    findFirst.mockResolvedValue(ownKey);

    await expect(service.updateApiKey('key-1', ['scope-probe:read'])).rejects.toThrow(
      'Cannot grant permissions the key owner does not hold: scope-probe:read',
    );
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('reads the caller’s own permissions for the caller’s own key when the key has the same audience', async () => {
    const { service, updateApiKey, findFirst, resolveEffectivePermissions } = build(
      Admin,
      MANAGER,
      undefined,
      AuthType.Session,
      { caller: true, key: true, resolver: resolverForRole(['device:read']) },
    );
    findFirst.mockResolvedValue(ownKey);

    await service.updateApiKey('key-1', ['scope-probe:read']);

    expect(resolveEffectivePermissions).not.toHaveBeenCalled();
    expect(updateApiKey).toHaveBeenCalledWith({
      body: { keyId: 'key-1', userId: 'u1', permissions: { 'scope-probe': ['read'] } },
    });
  });

  it('still refuses a key that the caller does not hold, in the operator audience', async () => {
    const { service, updateApiKey, findFirst } = build(
      Admin,
      ['service-user:manage', 'api-key:update', 'device:read'],
      undefined,
      AuthType.Session,
      { caller: true, key: true, resolver: resolverForRole(['device:read', 'scope-probe:read']) },
    );
    findFirst.mockResolvedValue(serviceUserKey);

    await expect(service.updateApiKey('key-1', ['scope-probe:read'])).rejects.toThrow(
      'Cannot grant permissions you do not hold: scope-probe:read',
    );
    expect(updateApiKey).not.toHaveBeenCalled();
  });
});

describe('OrganizationApiKeysService.createApiKey owner check', () => {
  const OPERATOR_OWNER = ['api-key:create', 'device:read', 'scope-probe:read'];

  it('mints the operator-scope key for a session of the instance operator organization with no staff policy', async () => {
    const { service, createApiKey, resolveEffectivePermissions } = build(
      Admin,
      OPERATOR_OWNER,
      [],
      AuthType.Session,
      {
        caller: true,
        organization: { id: 'org-1', isInstanceOperator: true },
        service: new OperatorAudienceService(new DesignationOperatorPolicy(), new NoStaffPolicy()),
      },
    );

    await service.createApiKey({}, { name: 'k', permissions: ['scope-probe:read'] });

    expect(createApiKey).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ permissions: { 'scope-probe': ['read'] } }) }),
    );
    expect(resolveEffectivePermissions).not.toHaveBeenCalled();
  });

  it('refuses a key that the caller does not hold before the owner check', async () => {
    const { service, createApiKey, resolvesOperatorScope } = build(Admin, ['api-key:create', 'device:read']);

    await expect(service.createApiKey({}, { name: 'k', permissions: ['scope-probe:read'] })).rejects.toThrow(
      'Cannot grant permissions you do not hold: scope-probe:read',
    );
    expect(resolvesOperatorScope).not.toHaveBeenCalled();
    expect(createApiKey).not.toHaveBeenCalled();
  });

  it('refuses a key that the new own key would not hold at request time', async () => {
    const { service, createApiKey } = build(Admin, OPERATOR_OWNER, ['device:read'], AuthType.Session, {
      caller: true,
      key: false,
    });

    await expect(service.createApiKey({}, { name: 'k', permissions: ['scope-probe:read'] })).rejects.toThrow(
      'Cannot grant permissions the key owner does not hold: scope-probe:read',
    );
    expect(createApiKey).not.toHaveBeenCalled();
  });
});

describe('OrganizationApiKeysService with a service user’s own API key against a sibling key', () => {
  const SERVICE_USER_KEY_SCOPE = ['device:read', 'service-user:read', 'deployment:create'];
  const siblingKey = {
    id: 'key-2',
    organizationId: 'org-1',
    userId: 'u1',
    name: 'deployer',
    permissions: '{"device":["read"],"deployment":["create"]}',
    user: { kind: UserKind.Service },
  };

  it('refuses to revoke the sibling key and records a denied service-user:manage intent', async () => {
    const { service, pushIntent, prismaDelete, findFirst } = build(
      Member,
      SERVICE_USER_KEY_SCOPE,
      SERVICE_USER_KEY_SCOPE,
      AuthType.ApiKey,
    );
    findFirst.mockResolvedValue(siblingKey);
    const attempt = service.deleteApiKey('key-2');
    await expectHttpStatus(attempt, HttpStatus.FORBIDDEN);
    await expect(attempt).rejects.toThrow(SERVICE_USER_SESSION_REQUIRED_MESSAGE);
    expect(prismaDelete).not.toHaveBeenCalled();
    expect(pushIntent).toHaveBeenCalledWith('service-user', 'manage', true);
    expect(pushIntent).not.toHaveBeenCalledWith('api-key', 'delete', false);
  });

  it('refuses to narrow the sibling key’s scope', async () => {
    const { service, updateApiKey, findFirst } = build(
      Member,
      SERVICE_USER_KEY_SCOPE,
      SERVICE_USER_KEY_SCOPE,
      AuthType.ApiKey,
    );
    findFirst.mockResolvedValue(siblingKey);
    const attempt = service.updateApiKey('key-2', ['device:read']);
    await expectHttpStatus(attempt, HttpStatus.FORBIDDEN);
    await expect(attempt).rejects.toThrow(SERVICE_USER_SESSION_REQUIRED_MESSAGE);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('refuses even when the key’s context carries service-user:manage', async () => {
    const scope = [...SERVICE_USER_KEY_SCOPE, 'service-user:manage', 'api-key:delete'];
    const { service, prismaDelete, findFirst } = build(Admin, scope, scope, AuthType.ApiKey);
    findFirst.mockResolvedValue(siblingKey);
    await expectHttpStatus(service.deleteApiKey('key-2'), HttpStatus.FORBIDDEN);
    expect(prismaDelete).not.toHaveBeenCalled();
  });

  it('refuses a session manager who holds api-key:delete but not service-user:manage', async () => {
    const { service, prismaDelete, findFirst } = build(Admin, ['api-key:delete', 'api-key:read']);
    findFirst.mockResolvedValue({ ...siblingKey, userId: 'svc-1' });
    await expectHttpStatus(service.deleteApiKey('key-2'), HttpStatus.FORBIDDEN);
    expect(prismaDelete).not.toHaveBeenCalled();
  });

  it('lets a session manager with service-user:manage revoke the key and supersede that intent', async () => {
    const { service, pushIntent, finalizeIntents, prismaDelete, findFirst } = build(Admin, ['service-user:manage']);
    findFirst.mockResolvedValue({ ...siblingKey, userId: 'svc-1' });
    await expect(service.deleteApiKey('key-2')).resolves.toEqual({ success: true });
    expect(prismaDelete).toHaveBeenCalledWith({ where: { id: 'key-2' } });
    expect(pushIntent).toHaveBeenCalledWith('service-user', 'manage', false);
    expect(finalizeIntents).toHaveBeenCalledWith(['intent-1']);
  });
});

describe('OrganizationApiKeysService ownership-based management (manage own without the permission)', () => {
  const ownRow = {
    id: 'key-1',
    organizationId: 'org-1',
    userId: 'u1',
    name: 'k',
    start: null,
    prefix: null,
    enabled: true,
    expiresAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    requestCount: 0,
    remaining: null,
    lastRequest: null,
    metadata: null,
    permissions: null,
    user: { name: 'A', email: 'a@example.com', members: [] },
  };

  it('lets a Member delete their OWN key without holding api-key:delete', async () => {
    const { service, prismaDelete, findFirst } = build(Member);
    findFirst.mockResolvedValue({ id: 'key-1', organizationId: 'org-1', userId: 'u1', user: { kind: UserKind.Human } });
    await expect(service.deleteApiKey('key-1')).resolves.toEqual({ success: true });
    expect(prismaDelete).toHaveBeenCalledWith({ where: { id: 'key-1' } });
  });

  it('refuses an API key scoped only to api-key:read deleting a sibling key owned by the same user', async () => {
    const { service, prismaDelete, findFirst } = build(Member, ['api-key:read'], ['api-key:read'], AuthType.ApiKey);
    findFirst.mockResolvedValue({
      id: 'key-2',
      organizationId: 'org-1',
      userId: 'u1',
      name: 'operator',
      user: { kind: UserKind.Human },
    });
    await expectHttpStatus(service.deleteApiKey('key-2'), HttpStatus.FORBIDDEN);
    expect(prismaDelete).not.toHaveBeenCalled();
  });

  it('refuses a read-scoped API key restoring inherit on its own key', async () => {
    const { service, updateApiKey, findFirst } = build(Member, ['api-key:read'], ['api-key:read'], AuthType.ApiKey);
    findFirst.mockResolvedValue(ownRow);
    await expectHttpStatus(service.updateApiKey('key-1', null), HttpStatus.FORBIDDEN);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('refuses a read-scoped API key restoring inherit on a same-owner sibling', async () => {
    const { service, updateApiKey, findFirst } = build(Member, ['api-key:read'], ['api-key:read'], AuthType.ApiKey);
    findFirst.mockResolvedValue({ ...ownRow, id: 'key-2', name: 'operator' });
    await expectHttpStatus(service.updateApiKey('key-2', null), HttpStatus.FORBIDDEN);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('lets an API key that holds api-key:delete delete a same-owner key', async () => {
    const { service, prismaDelete, findFirst } = build(
      Member,
      ['api-key:delete'],
      ['api-key:delete'],
      AuthType.ApiKey,
    );
    findFirst.mockResolvedValue({
      id: 'key-2',
      organizationId: 'org-1',
      userId: 'u1',
      name: 'operator',
      user: { kind: UserKind.Human },
    });
    await expect(service.deleteApiKey('key-2')).resolves.toEqual({ success: true });
    expect(prismaDelete).toHaveBeenCalledWith({ where: { id: 'key-2' } });
  });

  it('lets an API key that holds api-key:update change a same-owner key', async () => {
    const { service, updateApiKey, findFirst, finalizeIntents } = build(
      Member,
      ['api-key:update', 'device:read'],
      ['api-key:update', 'device:read'],
      AuthType.ApiKey,
    );
    findFirst.mockResolvedValue({ ...ownRow, id: 'key-2', name: 'operator' });
    await service.updateApiKey('key-2', ['device:read']);
    expect(updateApiKey).toHaveBeenCalledWith({
      body: { keyId: 'key-2', userId: 'u1', permissions: { device: ['read'] } },
    });
    expect(finalizeIntents).toHaveBeenCalledWith(['intent-1']);
  });

  it('blocks a Member deleting someone else’s key', async () => {
    const { service, prismaDelete, findFirst } = build(Member);
    findFirst.mockResolvedValue({
      id: 'key-1',
      organizationId: 'org-1',
      userId: 'other-user',
      user: { kind: UserKind.Human },
    });
    await expect(service.deleteApiKey('key-1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prismaDelete).not.toHaveBeenCalled();
  });

  it('lets a Member edit their OWN key (still capped at their own permissions)', async () => {
    const { service, updateApiKey, findFirst } = build(Member, ['device:read']);
    findFirst.mockResolvedValue(ownRow);
    await service.updateApiKey('key-1', ['device:read']);
    expect(updateApiKey).toHaveBeenCalled();
  });

  it('blocks an owner from granting their key a permission they do not hold', async () => {
    const { service, updateApiKey, findFirst } = build(Member, ['device:read']);
    findFirst.mockResolvedValue(ownRow);
    await expect(service.updateApiKey('key-1', ['device-secret:access'])).rejects.toBeInstanceOf(ForbiddenException);
    expect(updateApiKey).not.toHaveBeenCalled();
  });

  it('blocks a Member editing someone else’s key', async () => {
    const { service, updateApiKey, findFirst } = build(Member, ['device:read']);
    findFirst.mockResolvedValue({ ...ownRow, userId: 'other-user' });
    await expect(service.updateApiKey('key-1', ['device:read'])).rejects.toBeInstanceOf(ForbiddenException);
    expect(updateApiKey).not.toHaveBeenCalled();
  });
});

describe('OrganizationApiKeysService tenant scoping (IDOR defense)', () => {
  it('getApiKey throws NOT_FOUND for a cross-org key and scopes the lookup by organizationId', async () => {
    const { service, findFirst } = build(Admin);
    findFirst.mockResolvedValueOnce(null);
    await expectHttpStatus(service.getApiKey('key-other'), HttpStatus.NOT_FOUND);
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'key-other', organizationId: 'org-1' }) }),
    );
  });

  it('deleteApiKey throws NOT_FOUND for a cross-org key and never deletes the row', async () => {
    const { service, findFirst, prismaDelete } = build(Admin);
    findFirst.mockResolvedValueOnce(null);
    await expectHttpStatus(service.deleteApiKey('key-other'), HttpStatus.NOT_FOUND);
    expect(prismaDelete).not.toHaveBeenCalled();
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 'key-other', organizationId: 'org-1' }) }),
    );
  });
});

// The contract advertises `filters` on this route, so dropping the expression would answer a
// narrowing request with the whole key list under a meta block that looks like a filtered one.
describe('OrganizationApiKeysService.listApiKeys advanced filters', () => {
  const whereOf = (mock: { mock: { calls: unknown[][] } }) =>
    (mock.mock.calls[0][0] as { where: Record<string, unknown> }).where;

  it('narrows on name, and counts the same narrowed set so meta cannot overstate it', async () => {
    const { service, findMany, count } = build(Admin, ['api-key:read']);

    await service.listApiKeys({ filters: 'name:eq:ci-key' });

    const expected = {
      organizationId: 'org-1',
      enabled: true,
      AND: [{ name: { equals: 'ci-key', mode: 'insensitive' } }],
    };
    expect(whereOf(findMany)).toEqual(expected);
    expect(whereOf(count)).toEqual(expected);
  });

  it('narrows on the creator email through the user relation', async () => {
    const { service, findMany } = build(Admin, ['api-key:read']);

    await service.listApiKeys({ filters: 'createdByEmail:contains:acme' });

    expect(whereOf(findMany)).toEqual({
      organizationId: 'org-1',
      enabled: true,
      AND: [{ user: { email: { contains: 'acme', mode: 'insensitive' } } }],
    });
  });

  // `ApiKey.name` is nullable, so a plain NOT ILIKE would hide every unnamed key from a neq query.
  it('keeps unnamed keys when excluding a name', async () => {
    const { service, findMany } = build(Admin, ['api-key:read']);

    await service.listApiKeys({ filters: 'name:neq:ci-key' });

    expect(whereOf(findMany)).toEqual({
      organizationId: 'org-1',
      enabled: true,
      AND: [{ OR: [{ name: { not: 'ci-key', mode: 'insensitive' } }, { name: null }] }],
    });
  });

  it('drops an unknown filter field rather than widening or rejecting the query', async () => {
    const { service, findMany } = build(Admin, ['api-key:read']);

    await service.listApiKeys({ filters: 'secret:eq:brk_live' });

    expect(whereOf(findMany)).toEqual({ organizationId: 'org-1', enabled: true });
  });
});

describe('OrganizationApiKeysService.listApiKeys stored scope projection', () => {
  it('keeps operator-scope plugin keys a stored key scope holds', async () => {
    const { service, findMany, count } = build(Admin, ['api-key:read']);
    findMany.mockResolvedValueOnce([
      {
        id: 'key-1',
        name: 'ops',
        userId: 'u1',
        organizationId: 'org-1',
        permissions: '{"device":["read"],"fixture-ops":["read"]}',
        user: { name: 'A', email: 'a@example.com', members: [] },
      },
    ]);
    count.mockResolvedValueOnce(1);

    const result = await service.listApiKeys({});

    expect([...(result.data[0].permissions ?? [])].sort()).toEqual(['device:read', 'fixture-ops:read']);
  });
});
