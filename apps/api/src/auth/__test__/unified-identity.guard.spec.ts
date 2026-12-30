import { IS_PUBLIC_KEY, organizationSsoProviderId, type RouteAudience } from '@hydrahost/plugin-sdk';
import {
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { type PermissionDefinition, RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole } from '@repo/database';
import { randomUUID } from 'crypto';
import { describe, expect, it, vi } from 'vitest';
import { ssoStaffRuleFor } from '../../common/authz/__test__/staff-rule-test-helpers';
import { OperatorAudienceService } from '../../common/authz/operator-audience';
import { DesignationOperatorPolicy } from '../../common/authz/operator-policy';
import { NoStaffPolicy, type StaffCandidate, type StaffPolicy } from '../../common/authz/staff-policy';
import { ContextService } from '../../common/context/context.service';
import { IS_SESSION_ONLY_KEY } from '../decorators/session-only.decorator';
import { AuthType } from '../identity-context';
import { UnifiedIdentityGuard } from '../unified-identity.guard';
import { makeContextWithRequest } from './guard-test-helpers';

const ORG_ID = randomUUID();
const STAFF_ORG_ID = randomUUID();
const USER_ID = randomUUID();
const API_KEY_ID = randomUUID();

function makeApiKey(overrides: Record<string, unknown> = {}) {
  return {
    id: API_KEY_ID,
    key: 'test_key_value',
    referenceId: USER_ID,
    name: 'Test Key',
    start: null,
    prefix: null,
    enabled: true,
    permissions: null,
    metadata: { organizationId: ORG_ID },
    ...overrides,
  };
}

function makeVerifyApiKeyResult(key: ReturnType<typeof makeApiKey>) {
  return {
    valid: true,
    error: null,
    key,
  };
}

function makeMember() {
  const now = new Date();
  return {
    id: randomUUID(),
    userId: USER_ID,
    organizationId: ORG_ID,
    role: OrganizationMembershipRole.Member,
    assignedRoleId: 'role-member',
    createdAt: now,
    updatedAt: now,
    user: {
      id: USER_ID,
      name: 'Test User',
      email: 'test@example.com',
      banned: false,
      banExpires: null,
    },
    organization: {
      id: ORG_ID,
      name: 'Test Org',
      slug: 'test-org',
      logo: null,
      metadata: null,
      deletedAt: null,
      suspendedAt: null,
      isInstanceOperator: false,
      createdAt: now,
      updatedAt: now,
      members: [],
    },
  };
}

function makeStaffMember() {
  const member = makeMember();
  return {
    ...member,
    organizationId: STAFF_ORG_ID,
    assignedRoleId: 'role-staff',
    organization: { ...member.organization, id: STAFF_ORG_ID },
  };
}

const SESSION_CREATED_AT = new Date('2026-11-01T00:00:00Z');

function makeSession(
  overrides: { activeOrganizationId?: string | null; userId?: string; ssoProviderId?: string; staffHost?: boolean } = {},
) {
  return {
    session: {
      activeOrganizationId: 'activeOrganizationId' in overrides ? overrides.activeOrganizationId : ORG_ID,
      createdAt: SESSION_CREATED_AT,
      ...(overrides.ssoProviderId === undefined ? {} : { ssoProviderId: overrides.ssoProviderId }),
      ...(overrides.staffHost === undefined ? {} : { staffHost: overrides.staffHost }),
    },
    user: { id: overrides.userId ?? USER_ID, name: 'Test User', email: 'test@example.com' },
  };
}

function makeOperatorAudience(staffPolicy: StaffPolicy = new NoStaffPolicy()) {
  return new OperatorAudienceService(new DesignationOperatorPolicy(), staffPolicy);
}

function makeExecutionContext(headers: Record<string, string> = { 'x-api-key': 'test_key_value' }): ExecutionContext {
  return makeContextWithRequest(headers).context;
}

function makeGuard(
  verifyApiKeyResult: ReturnType<typeof makeVerifyApiKeyResult> | null,
  memberResult: ReturnType<typeof makeMember> | null = makeMember(),
  opts: {
    session?: unknown;
    bannedUser?: { banned: boolean; banExpires: Date | null } | null;
    sessionOnly?: boolean;
    apiKeyOrgColumn?: string | null;
    apiKeyStoredPermissions?: unknown;
    memberPermissions?: string[];
    staffPolicy?: StaffPolicy;
    publicMark?: boolean;
    routeAudience?: RouteAudience;
    onStaffHost?: boolean;
    membersByOrganization?: Record<string, ReturnType<typeof makeMember> | null>;
    staffRoleHoldsOperatorScope?: boolean;
  } = {},
) {
  const authClient = {
    api: {
      verifyApiKey: vi.fn().mockResolvedValue(verifyApiKeyResult),
      getSession: vi.fn().mockResolvedValue(opts.session ?? null),
    },
  };

  const { membersByOrganization } = opts;
  const repo = {
    findOrganizationMember:
      membersByOrganization === undefined
        ? vi.fn().mockResolvedValue(memberResult)
        : vi.fn(async (_userId: string, organizationId: string) => membersByOrganization[organizationId] ?? null),
    findStrictSsoGate: vi.fn().mockResolvedValue(null),
  };

  const apiKeyOrgColumn = 'apiKeyOrgColumn' in opts ? opts.apiKeyOrgColumn : ORG_ID;
  const apiKeyStoredPermissions =
    'apiKeyStoredPermissions' in opts ? opts.apiKeyStoredPermissions : verifyApiKeyResult?.key?.permissions;
  const prisma = {
    user: { findUnique: vi.fn().mockResolvedValue(opts.bannedUser ?? null) },
    apiKey: {
      findUnique: vi.fn().mockResolvedValue({
        organizationId: apiKeyOrgColumn,
        permissions: apiKeyStoredPermissions,
        enabled: true,
      }),
    },
  };

  const reflector = {
    getAllAndOverride: vi.fn(
      (key: unknown) =>
        (Boolean(opts.sessionOnly) && key === IS_SESSION_ONLY_KEY) || (Boolean(opts.publicMark) && key === IS_PUBLIC_KEY),
    ),
  } as unknown as Reflector;

  const identitySetter = vi.fn();
  const contextService = { onStaffHost: opts.onStaffHost ?? false };
  Object.defineProperty(contextService, 'identity', {
    set: identitySetter,
    get: vi.fn(),
    configurable: true,
  });

  const logger = {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    verbose: vi.fn(),
  };

  const rbacResolver = {
    resolveEffectivePermissions: vi.fn().mockResolvedValue(new Set<string>(opts.memberPermissions ?? [])),
    holdsOperatorScope: vi.fn().mockResolvedValue(opts.staffRoleHoldsOperatorScope ?? true),
  };

  const guard = new UnifiedIdentityGuard(
    authClient as any,
    repo as any,
    prisma as any,
    reflector,
    contextService as any,
    rbacResolver as any,
    makeOperatorAudience(opts.staffPolicy),
    { get: vi.fn() } as any,
    logger as any,
    { audienceOf: () => opts.routeAudience },
  );

  return { guard, authClient, repo, prisma, logger, identitySetter, rbacResolver };
}

describe('UnifiedIdentityGuard — plugin route table', () => {
  it('lets a route through with no session when the route table says public', async () => {
    const { guard, authClient } = makeGuard(null, makeMember(), { routeAudience: 'public' });

    await expect(guard.canActivate(makeExecutionContext({}))).resolves.toBe(true);
    expect(authClient.api.getSession).not.toHaveBeenCalled();
  });

  it('asks for an identity when the route table says tenant, also with the public mark', async () => {
    const { guard } = makeGuard(null, makeMember(), { publicMark: true, routeAudience: 'tenant' });

    await expect(guard.canActivate(makeExecutionContext({}))).rejects.toThrow(UnauthorizedException);
  });

  it('keeps the public mark for a handler that the route table does not know', async () => {
    const { guard } = makeGuard(null, makeMember(), { publicMark: true });

    await expect(guard.canActivate(makeExecutionContext({}))).resolves.toBe(true);
  });
});

describe('UnifiedIdentityGuard — API key path', () => {
  it('allows access when the api-key row has a server-assigned organizationId', async () => {
    const key = makeApiKey();
    const { guard } = makeGuard(makeVerifyApiKeyResult(key));

    const result = await guard.canActivate(makeExecutionContext());

    expect(result).toBe(true);
  });

  it('rejects a key whose prisma organizationId column is null (metadata-minted key)', async () => {
    const key = makeApiKey({ metadata: { organizationId: ORG_ID } });
    const { guard, logger } = makeGuard(makeVerifyApiKeyResult(key), makeMember(), { apiKeyOrgColumn: null });

    await expect(guard.canActivate(makeExecutionContext())).rejects.toThrow(UnauthorizedException);
    expect(logger.error).toHaveBeenCalledWith('API key has no server-assigned organization');
  });

  it('scopes the key by the prisma column and ignores client-supplied metadata', async () => {
    const key = makeApiKey({ metadata: { organizationId: 'attacker-supplied-org' } });
    const { guard, repo } = makeGuard(makeVerifyApiKeyResult(key));

    await guard.canActivate(makeExecutionContext());

    expect(repo.findOrganizationMember).toHaveBeenCalledWith(USER_ID, ORG_ID);
  });

  it('scopes a key to the live intersection of its permissions and the member’s current set', async () => {
    const key = makeApiKey({ permissions: { device: ['read'], 'device-secret': ['access'] } });
    const { guard, identitySetter } = makeGuard(makeVerifyApiKeyResult(key), makeMember(), {
      memberPermissions: ['device:read', 'deployment:create'],
    });

    await guard.canActivate(makeExecutionContext());

    const identity = identitySetter.mock.calls[0][0];
    expect([...identity.permissions]).toEqual(['device:read']);
  });

  it.each([null, {}, '{}'])(
    'a key with inheritance marker %j uses the owner’s full live permissions',
    async (permissions) => {
      const key = makeApiKey({ permissions });
      const { guard, identitySetter } = makeGuard(makeVerifyApiKeyResult(key), makeMember(), {
        memberPermissions: ['device:read', 'deployment:create', 'api-key:update', 'organization:manage-owners'],
      });

      await guard.canActivate(makeExecutionContext());

      const identity = identitySetter.mock.calls[0][0];
      expect([...identity.permissions]).toEqual([
        'device:read',
        'deployment:create',
        'api-key:update',
        'organization:manage-owners',
      ]);
    },
  );

  it.each([
    ['malformed JSON', '{invalid'],
    ['non-object JSON', '["device:read"]'],
    ['array value', { device: 'read' }],
  ])('a key with %s scope fails closed to zero permissions', async (_label, permissions) => {
    const key = makeApiKey({ permissions: null });
    const { guard, identitySetter, logger } = makeGuard(makeVerifyApiKeyResult(key), makeMember(), {
      memberPermissions: ['device:read', 'deployment:create'],
      apiKeyStoredPermissions: permissions,
    });

    await guard.canActivate(makeExecutionContext());

    expect([...identitySetter.mock.calls[0][0].permissions]).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith('API key has malformed permission scope');
  });

  it('rejects with 401 when API key verification fails', async () => {
    const { guard } = makeGuard({ valid: false, error: null, key: null } as any);

    await expect(guard.canActivate(makeExecutionContext())).rejects.toThrow(UnauthorizedException);
  });

  it('throws 429 when API key is rate limited', async () => {
    const { guard } = makeGuard({
      valid: false,
      error: { code: 'RATE_LIMITED', message: 'Too many requests' },
      key: null,
    } as any);

    await expect(guard.canActivate(makeExecutionContext())).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
  });

  it('rejects when API key owner is not a member of the organization', async () => {
    const key = makeApiKey();
    const { guard } = makeGuard(makeVerifyApiKeyResult(key), null);

    await expect(guard.canActivate(makeExecutionContext())).rejects.toThrow(UnauthorizedException);
  });

  it('rejects with 403 a key whose owner is a disabled service user', async () => {
    const key = makeApiKey();
    const member = makeMember();
    const disabled = { ...member, user: { ...member.user, kind: 'Service', banned: true } };
    const { guard, identitySetter } = makeGuard(makeVerifyApiKeyResult(key), disabled, {
      memberPermissions: ['device:read'],
    });

    await expect(guard.canActivate(makeExecutionContext())).rejects.toMatchObject({ status: HttpStatus.FORBIDDEN });
    expect(identitySetter).not.toHaveBeenCalled();
  });

  it('rejects when API key owner belongs to a deleted organization', async () => {
    const key = makeApiKey();
    const member = makeMember();
    member.organization.deletedAt = new Date();
    const { guard } = makeGuard(makeVerifyApiKeyResult(key), member);

    await expect(guard.canActivate(makeExecutionContext())).rejects.toThrow(HttpException);
  });

  it('returns true for public routes without authentication', async () => {
    const reflector = {
      getAllAndOverride: vi.fn().mockReturnValueOnce(true),
    } as unknown as Reflector;

    const guard = new UnifiedIdentityGuard(
      {} as any,
      {} as any,
      {} as any,
      reflector,
      {} as any,
      {} as any,
      makeOperatorAudience(),
      { get: vi.fn() } as any,
      { error: vi.fn(), warn: vi.fn() } as any,
    );

    const result = await guard.canActivate(makeExecutionContext());

    expect(result).toBe(true);
    expect(reflector.getAllAndOverride).toHaveBeenCalledWith('isPublic', expect.any(Array));
  });

  it('sets identity context with organizationId sourced from the prisma column', async () => {
    const key = makeApiKey({ metadata: { organizationId: ORG_ID } });
    const identitySetter = vi.fn();
    const { guard } = makeGuard(makeVerifyApiKeyResult(key));

    const contextService = (guard as any).contextService;
    Object.defineProperty(contextService, 'identity', {
      set: identitySetter,
      configurable: true,
    });

    await guard.canActivate(makeExecutionContext());

    expect(identitySetter).toHaveBeenCalledWith(
      expect.objectContaining({
        authType: AuthType.ApiKey,
        organizationId: ORG_ID,
      }),
    );
  });

  it('enriches the apiKey in identity context with organizationId from the prisma column', async () => {
    const key = makeApiKey({ metadata: { organizationId: ORG_ID } });
    const identitySetter = vi.fn();
    const { guard } = makeGuard(makeVerifyApiKeyResult(key));

    const contextService = (guard as any).contextService;
    Object.defineProperty(contextService, 'identity', {
      set: identitySetter,
      configurable: true,
    });

    await guard.canActivate(makeExecutionContext());

    const identity = identitySetter.mock.calls[0][0];
    expect(identity.apiKey.organizationId).toBe(ORG_ID);
  });
});

const SESSION_HEADERS = { cookie: 'better-auth.session_token=abc' };

describe('UnifiedIdentityGuard — session path', () => {
  it('sets the identity context from the member record', async () => {
    const member = makeMember();
    const session = makeSession();
    const { guard, identitySetter, repo } = makeGuard(null, member, { session });

    const result = await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

    expect(result).toBe(true);
    expect(repo.findOrganizationMember).toHaveBeenCalledWith(USER_ID, ORG_ID);
    expect(identitySetter).toHaveBeenCalledWith(
      expect.objectContaining({
        authType: AuthType.Session,
        organizationId: ORG_ID,
        organization: member.organization,
        role: member.role,
        session,
      }),
    );
  });

  it('rejects with 401 when there is no valid session', async () => {
    const { guard } = makeGuard(null, makeMember(), { session: null });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects with 401 when the session has no activeOrganizationId', async () => {
    const session = makeSession({ activeOrganizationId: null });
    const { guard, repo, logger } = makeGuard(null, makeMember(), { session });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(UnauthorizedException);
    expect(repo.findOrganizationMember).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('Session is missing an active organization ID');
  });

  it('rejects with 401 when the session user id is missing', async () => {
    const session = makeSession({ userId: '' });
    const { guard, repo, logger } = makeGuard(null, makeMember(), { session });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(UnauthorizedException);
    expect(repo.findOrganizationMember).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('Session is missing a user ID');
  });

  it('rejects with 401 when no matching organization member is found', async () => {
    const { guard } = makeGuard(null, null, { session: makeSession() });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(UnauthorizedException);
  });

  it('rejects when the organization has been deleted', async () => {
    const member = makeMember();
    member.organization.deletedAt = new Date();
    const { guard } = makeGuard(null, member, { session: makeSession() });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(HttpException);
  });

  it('rejects a session of a suspended organization', async () => {
    const member = makeMember();
    member.organization.suspendedAt = new Date();
    const { guard } = makeGuard(null, member, { session: makeSession() });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
    });
  });

  it('rejects when the session user is banned', async () => {
    const member = makeMember();
    member.user.banned = true;
    const { guard } = makeGuard(null, member, { session: makeSession() });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(HttpException);
  });
});

describe('UnifiedIdentityGuard — operator audience', () => {
  function makeOperatorMember() {
    const member = makeMember();
    member.organization.isInstanceOperator = true;
    return member;
  }

  it('resolves a tenant session without the operator audience', async () => {
    const { guard, rbacResolver } = makeGuard(null, makeMember(), { session: makeSession() });

    await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

    expect(rbacResolver.resolveEffectivePermissions).toHaveBeenCalledWith('role-member', { operatorAudience: false });
  });

  it('resolves an instance operator session with the operator audience', async () => {
    const { guard, rbacResolver } = makeGuard(null, makeOperatorMember(), { session: makeSession() });

    await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

    expect(rbacResolver.resolveEffectivePermissions).toHaveBeenCalledWith('role-member', { operatorAudience: true });
  });

  it('resolves a tenant API key without the operator audience', async () => {
    const { guard, rbacResolver } = makeGuard(makeVerifyApiKeyResult(makeApiKey()), makeMember());

    await guard.canActivate(makeExecutionContext());

    expect(rbacResolver.resolveEffectivePermissions).toHaveBeenCalledWith('role-member', { operatorAudience: false });
  });

  it('resolves an instance operator API key with the operator audience', async () => {
    const { guard, rbacResolver } = makeGuard(makeVerifyApiKeyResult(makeApiKey()), makeOperatorMember());

    await guard.canActivate(makeExecutionContext());

    expect(rbacResolver.resolveEffectivePermissions).toHaveBeenCalledWith('role-member', { operatorAudience: true });
  });

  it('hands the staff policy the user, organization and session start of a session', async () => {
    const isStaff = vi.fn().mockReturnValue(true);
    const { guard, rbacResolver } = makeGuard(null, makeMember(), {
      session: makeSession({ staffHost: true }),
      onStaffHost: true,
      staffPolicy: { staffOrganizationId: () => ORG_ID, isStaff },
    });

    await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

    expect(isStaff).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        memberOrganizationIds: [ORG_ID],
        authType: 'session',
        sessionProviderId: null,
        sessionCreatedAt: SESSION_CREATED_AT,
        onStaffHost: true,
      }),
    );
    expect(rbacResolver.resolveEffectivePermissions).toHaveBeenCalledWith('role-member', { operatorAudience: true });
  });

  it('hands the staff policy the SSO provider of a stamped session', async () => {
    const isStaff = vi.fn().mockReturnValue(false);
    const { guard } = makeGuard(null, makeMember(), {
      session: makeSession({ ssoProviderId: 'org-staff' }),
      staffPolicy: { staffOrganizationId: () => null, isStaff },
    });

    await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

    expect(isStaff).toHaveBeenCalledWith(
      expect.objectContaining({ sessionProviderId: 'org-staff', sessionCreatedAt: SESSION_CREATED_AT }),
    );
  });

  it('hands the staff policy an API key with no session', async () => {
    const isStaff = vi.fn().mockReturnValue(false);
    const { guard } = makeGuard(makeVerifyApiKeyResult(makeApiKey()), makeMember(), {
      staffPolicy: { staffOrganizationId: () => null, isStaff },
    });

    await guard.canActivate(makeExecutionContext());

    expect(isStaff).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: USER_ID,
        memberOrganizationIds: [ORG_ID],
        authType: 'api-key',
        sessionProviderId: null,
        sessionCreatedAt: null,
        onStaffHost: false,
      }),
    );
  });

  it('hands the staff policy the hostname fact of the request context', async () => {
    const isStaff = vi.fn().mockReturnValue(false);
    const staffPolicy = { staffOrganizationId: () => null, isStaff };
    const session = makeSession({ staffHost: true });
    const onSession = makeGuard(null, makeMember(), { session, staffPolicy, onStaffHost: true });
    const onApiKey = makeGuard(makeVerifyApiKeyResult(makeApiKey()), makeMember(), { staffPolicy, onStaffHost: true });

    await onSession.guard.canActivate(makeExecutionContext(SESSION_HEADERS));
    await onApiKey.guard.canActivate(makeExecutionContext());

    expect(isStaff).toHaveBeenCalledTimes(2);
    expect(isStaff).toHaveBeenNthCalledWith(1, expect.objectContaining({ authType: 'session', onStaffHost: true }));
    expect(isStaff).toHaveBeenNthCalledWith(2, expect.objectContaining({ authType: 'api-key', onStaffHost: true }));
  });
});

describe('UnifiedIdentityGuard — operator-scope key of an owner-capable role', () => {
  const SCOPE_CATALOG: PermissionDefinition[] = [
    { resource: 'device', action: 'read', description: '', audit: 'read-only' },
    { resource: 'member', action: 'read', description: '', audit: 'read-only' },
    { resource: 'scope-probe', action: 'read', description: '', audit: 'read-only', scope: 'operator' },
  ];
  const ROLE_ROWS: Record<string, string[]> = {
    'role-owner': ['device:read', 'member:read'],
    'role-reader': ['device:read'],
    'role-scope-reader': ['device:read', 'scope-probe:read'],
  };
  const staffRule = ssoStaffRuleFor(STAFF_ORG_ID);

  function memberOf(organizationId: string, assignedRoleId: string, isInstanceOperator = false) {
    const member = makeMember();
    return {
      ...member,
      organizationId,
      assignedRoleId,
      organization: { ...member.organization, id: organizationId, isInstanceOperator },
    };
  }

  interface GuardRun {
    member: ReturnType<typeof memberOf>;
    staffPolicy?: StaffPolicy;
    onStaffHost?: boolean;
    session?: ReturnType<typeof makeSession>;
    apiKey?: boolean;
    keyPermissions?: string;
    keyGrant?: boolean;
    ownerLeft?: boolean;
  }

  async function afterGuard<T>(opts: GuardRun, read: (contextService: ContextService) => T) {
    const staffPolicy = opts.staffPolicy ?? new NoStaffPolicy();
    const contextService = new ContextService(new DesignationOperatorPolicy(), staffPolicy);
    const rolePrisma = {
      rolePermission: {
        findMany: vi.fn(async ({ where }: { where: { roleId: string } }) =>
          (ROLE_ROWS[where.roleId] ?? []).map((key) => {
            const [resource, action] = key.split(':');
            return { permission: { resource, action } };
          }),
        ),
      },
    };
    const guard = new UnifiedIdentityGuard(
      {
        api: {
          getSession: vi.fn().mockResolvedValue(opts.session ?? null),
          verifyApiKey: vi.fn().mockResolvedValue(makeVerifyApiKeyResult(makeApiKey())),
        },
      } as any,
      {
        findOrganizationMember: vi.fn().mockResolvedValue(opts.ownerLeft ? null : opts.member),
        findStrictSsoGate: vi.fn().mockResolvedValue(null),
      } as any,
      {
        apiKey: {
          findUnique: vi.fn().mockResolvedValue({
            organizationId: opts.member.organizationId,
            permissions: opts.keyPermissions ?? null,
            operatorScopeGranted: opts.keyGrant === undefined ? true : opts.keyGrant,
            enabled: true,
          }),
        },
      } as any,
      { getAllAndOverride: vi.fn().mockReturnValue(false) } as unknown as Reflector,
      contextService,
      new RbacResolverService(rolePrisma as never, { permissions: SCOPE_CATALOG, systemRoles: [] }),
      new OperatorAudienceService(new DesignationOperatorPolicy(), staffPolicy),
      { get: vi.fn() } as any,
      { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() } as any,
    );
    const headers = opts.apiKey ? { 'x-api-key': 'test_key_value' } : SESSION_HEADERS;

    return new Promise<T>((resolve, reject) => {
      contextService.run({ requestId: 'req-1', onStaffHost: opts.onStaffHost ?? false }, () => {
        guard.canActivate(makeExecutionContext(headers)).then(() => resolve(read(contextService)), reject);
      });
    });
  }

  function requireProbeAfterGuard(opts: GuardRun) {
    return afterGuard(opts, (contextService) => {
      const attempt = (resource: string, action: string): 'passed' | 'refused' => {
        try {
          contextService.requirePermission(resource, action);
          return 'passed';
        } catch (error) {
          if (error instanceof ForbiddenException) return 'refused';
          throw error;
        }
      };
      return { probe: attempt('scope-probe', 'read'), tenantKey: attempt('device', 'read') };
    });
  }

  const PASSED = { probe: 'passed', tenantKey: 'passed' };
  const TENANT_KEY_ONLY = { probe: 'refused', tenantKey: 'passed' };
  const REFUSED = { probe: 'refused', tenantKey: 'refused' };

  it('passes requirePermission for an owner-capable session of the instance operator organization', async () => {
    const outcome = await requireProbeAfterGuard({
      member: memberOf(ORG_ID, 'role-owner', true),
      session: makeSession(),
    });

    expect(outcome).toEqual(PASSED);
  });

  it('leaves the current session unbound on the identity branch', async () => {
    const binding = await afterGuard({ member: memberOf(ORG_ID, 'role-owner'), session: makeSession() }, (contextService) => {
      try {
        return contextService.requireCurrentSession;
      } catch (error) {
        return error instanceof UnauthorizedException ? null : error;
      }
    });

    expect(binding).toBeNull();
  });

  it('refuses requirePermission for an owner-capable session of a tenant organization', async () => {
    const outcome = await requireProbeAfterGuard({
      member: memberOf(ORG_ID, 'role-owner'),
      session: makeSession(),
    });

    expect(outcome).toEqual(TENANT_KEY_ONLY);
  });

  it('refuses requirePermission for an instance operator session whose role is not owner-capable', async () => {
    const outcome = await requireProbeAfterGuard({
      member: memberOf(ORG_ID, 'role-reader', true),
      session: makeSession(),
    });

    expect(outcome).toEqual(TENANT_KEY_ONLY);
  });

  it('passes for an owner-capable staff session on the staff hostname and refuses the same session facts elsewhere', async () => {
    const staffSession = (staffHost: boolean) =>
      makeSession({
        activeOrganizationId: STAFF_ORG_ID,
        ssoProviderId: organizationSsoProviderId(STAFF_ORG_ID),
        ...(staffHost ? { staffHost } : {}),
      });
    const member = memberOf(STAFF_ORG_ID, 'role-owner');

    const onStaffHost = await requireProbeAfterGuard({
      member,
      staffPolicy: staffRule,
      onStaffHost: true,
      session: staffSession(true),
    });
    const onCustomerHost = await requireProbeAfterGuard({ member, staffPolicy: staffRule, session: staffSession(false) });

    expect(onStaffHost).toEqual(PASSED);
    expect(onCustomerHost).toEqual(TENANT_KEY_ONLY);
  });

  it('refuses a session on the staff hostname that another SSO provider created', async () => {
    const outcome = await requireProbeAfterGuard({
      member: memberOf(STAFF_ORG_ID, 'role-owner'),
      staffPolicy: staffRule,
      onStaffHost: true,
      session: makeSession({
        activeOrganizationId: STAFF_ORG_ID,
        ssoProviderId: organizationSsoProviderId(ORG_ID),
        staffHost: true,
      }),
    });

    expect(outcome).toEqual(TENANT_KEY_ONLY);
  });

  it.each([
    ['an owner-capable role', 'role-owner'],
    ['a role that holds the key as a row', 'role-scope-reader'],
  ])('passes for an API key with an inherited scope of the staff organization with %s, on each hostname', async (_, role) => {
    const key = { member: memberOf(STAFF_ORG_ID, role), staffPolicy: staffRule, apiKey: true };

    expect(await requireProbeAfterGuard({ ...key, onStaffHost: true })).toEqual(PASSED);
    expect(await requireProbeAfterGuard(key)).toEqual(PASSED);
  });

  it('refuses an API key of the staff organization with no grant, on each hostname', async () => {
    const key = { member: memberOf(STAFF_ORG_ID, 'role-owner'), staffPolicy: staffRule, apiKey: true, keyGrant: false };

    expect(await requireProbeAfterGuard({ ...key, onStaffHost: true })).toEqual(TENANT_KEY_ONLY);
    expect(await requireProbeAfterGuard(key)).toEqual(TENANT_KEY_ONLY);
  });

  it('gives no operator-scope key to an explicit scope that names one when the key has no grant', async () => {
    const outcome = await requireProbeAfterGuard({
      member: memberOf(STAFF_ORG_ID, 'role-owner'),
      staffPolicy: staffRule,
      apiKey: true,
      keyGrant: false,
      keyPermissions: '{"scope-probe":["read"]}',
    });

    expect(outcome).toEqual(REFUSED);
  });

  it('refuses an API key of the staff organization whose owner does not hold the operator-scope key', async () => {
    const outcome = await requireProbeAfterGuard({
      member: memberOf(STAFF_ORG_ID, 'role-reader'),
      staffPolicy: staffRule,
      onStaffHost: true,
      apiKey: true,
    });

    expect(outcome).toEqual(TENANT_KEY_ONLY);
  });

  it('keeps an API key of the staff organization outside the operator audience', async () => {
    const inAudience = await afterGuard(
      { member: memberOf(STAFF_ORG_ID, 'role-owner'), staffPolicy: staffRule, onStaffHost: true, apiKey: true },
      (contextService) => contextService.isOperatorAudience,
    );

    expect(inAudience).toBe(false);
  });

  const audienceOf = (contextService: ContextService) => ({
    resolvesOperatorScope: contextService.resolvesOperatorScope,
    isStaff: contextService.isStaff,
    isOperatorAudience: contextService.isOperatorAudience,
  });
  const KEY_WITH_SCOPE = { resolvesOperatorScope: true, isStaff: false, isOperatorAudience: false };
  const NO_SCOPE = { resolvesOperatorScope: false, isStaff: false, isOperatorAudience: false };

  it('resolves the operator scope for a granted API key of the staff organization, outside staff and the operator audience', async () => {
    const key = { member: memberOf(STAFF_ORG_ID, 'role-owner'), staffPolicy: staffRule, apiKey: true, keyGrant: true };

    expect(await afterGuard({ ...key, onStaffHost: true }, audienceOf)).toEqual(KEY_WITH_SCOPE);
    expect(await afterGuard(key, audienceOf)).toEqual(KEY_WITH_SCOPE);
  });

  it('resolves no operator scope for an API key of the staff organization whose grant was removed', async () => {
    const outcome = await afterGuard(
      { member: memberOf(STAFF_ORG_ID, 'role-owner'), staffPolicy: staffRule, apiKey: true, keyGrant: false },
      audienceOf,
    );

    expect(outcome).toEqual(NO_SCOPE);
  });

  it.each([true, false])('resolves no operator scope for a key of a customer organization with the grant %s', async (keyGrant) => {
    const outcome = await afterGuard(
      { member: memberOf(ORG_ID, 'role-owner'), staffPolicy: staffRule, apiKey: true, keyGrant },
      audienceOf,
    );

    expect(outcome).toEqual(NO_SCOPE);
  });

  it('resolves no operator scope for a granted key when no staff policy is bound', async () => {
    const outcome = await afterGuard(
      { member: memberOf(STAFF_ORG_ID, 'role-owner'), apiKey: true, keyGrant: true },
      audienceOf,
    );

    expect(outcome).toEqual(NO_SCOPE);
  });

  it('resolves no operator scope for a customer session or a session of the staff organization that is not staff', async () => {
    const customer = await afterGuard({ member: memberOf(ORG_ID, 'role-owner'), session: makeSession() }, audienceOf);
    const passwordSession = await afterGuard(
      {
        member: memberOf(STAFF_ORG_ID, 'role-owner'),
        staffPolicy: staffRule,
        onStaffHost: true,
        session: makeSession({ activeOrganizationId: STAFF_ORG_ID, staffHost: true }),
      },
      audienceOf,
    );

    expect(customer).toEqual(NO_SCOPE);
    expect(passwordSession).toEqual(NO_SCOPE);
  });

  it('resolves the operator scope for a staff session from the operator audience', async () => {
    const outcome = await afterGuard(
      {
        member: memberOf(STAFF_ORG_ID, 'role-owner'),
        staffPolicy: staffRule,
        onStaffHost: true,
        session: makeSession({
          activeOrganizationId: STAFF_ORG_ID,
          ssoProviderId: organizationSsoProviderId(STAFF_ORG_ID),
          staffHost: true,
        }),
      },
      audienceOf,
    );

    expect(outcome).toEqual({ resolvesOperatorScope: true, isStaff: true, isOperatorAudience: true });
  });

  describe('staff session role', () => {
    const staffHostSession = () =>
      makeSession({
        activeOrganizationId: STAFF_ORG_ID,
        ssoProviderId: organizationSsoProviderId(STAFF_ORG_ID),
        staffHost: true,
      });
    const staffSessionRun = (assignedRoleId: string): GuardRun => ({
      member: memberOf(STAFF_ORG_ID, assignedRoleId),
      staffPolicy: staffRule,
      onStaffHost: true,
      session: staffHostSession(),
    });
    const STAFF = { resolvesOperatorScope: true, isStaff: true, isOperatorAudience: true };

    it('is not staff for a staff-organization role that holds no operator-scope key and is not owner-capable', async () => {
      const run = staffSessionRun('role-reader');

      expect(await afterGuard(run, audienceOf)).toEqual(NO_SCOPE);
      expect(await requireProbeAfterGuard(run)).toEqual(TENANT_KEY_ONLY);
    });

    it('is staff for a role that holds an operator-scope key but is not owner-capable', async () => {
      const run = staffSessionRun('role-scope-reader');

      expect(await afterGuard(run, audienceOf)).toEqual(STAFF);
      expect(await requireProbeAfterGuard(run)).toEqual(PASSED);
    });

    it('is staff for an owner-capable role', async () => {
      expect(await afterGuard(staffSessionRun('role-owner'), audienceOf)).toEqual(STAFF);
    });

    it.each([
      ['a role with no stored rows, which is what an archived role reads as', 'role-archived'],
      ['a role id that does not exist', 'role-missing'],
    ])('is not staff for %s', async (_, roleId) => {
      expect(await afterGuard(staffSessionRun(roleId), audienceOf)).toEqual(NO_SCOPE);
    });

    it('rejects the request when the role cannot be read, instead of falling back to staff', async () => {
      const failing = staffSessionRun('role-owner');
      const rolePrisma = { rolePermission: { findMany: vi.fn().mockRejectedValue(new Error('db down')) } };
      const contextService = new ContextService(new DesignationOperatorPolicy(), staffRule);
      const guard = new UnifiedIdentityGuard(
        { api: { getSession: vi.fn().mockResolvedValue(failing.session) } } as any,
        {
          findOrganizationMember: vi.fn().mockResolvedValue(failing.member),
          findStrictSsoGate: vi.fn().mockResolvedValue(null),
        } as any,
        { apiKey: { findUnique: vi.fn() } } as any,
        { getAllAndOverride: vi.fn().mockReturnValue(false) } as unknown as Reflector,
        contextService,
        new RbacResolverService(rolePrisma as never, { permissions: SCOPE_CATALOG, systemRoles: [] }),
        new OperatorAudienceService(new DesignationOperatorPolicy(), staffRule),
        { get: vi.fn() } as any,
        { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() } as any,
      );

      const attempt = new Promise((resolve, reject) => {
        contextService.run({ requestId: 'req-1', onStaffHost: true }, () => {
          guard.canActivate(makeExecutionContext(SESSION_HEADERS)).then(resolve, reject);
        });
      });

      await expect(attempt).rejects.toThrow('db down');
    });
  });

  it('caps an API key of the staff organization at its explicit scope', async () => {
    const key = { member: memberOf(STAFF_ORG_ID, 'role-owner'), staffPolicy: staffRule, apiKey: true };

    expect(await requireProbeAfterGuard({ ...key, keyPermissions: '{"device":["read"]}' })).toEqual(TENANT_KEY_ONLY);
    expect(await requireProbeAfterGuard({ ...key, keyPermissions: '{"scope-probe":["read"]}' })).toEqual({
      probe: 'passed',
      tenantKey: 'refused',
    });
  });

  it('gives no operator-scope key to an explicit scope that names one the owner does not hold', async () => {
    const outcome = await requireProbeAfterGuard({
      member: memberOf(STAFF_ORG_ID, 'role-reader'),
      staffPolicy: staffRule,
      apiKey: true,
      keyPermissions: '{"scope-probe":["read"]}',
    });

    expect(outcome).toEqual(REFUSED);
  });

  it.each([
    ['the staff organization is another organization', staffRule, ORG_ID],
    ['no staff policy is bound', new NoStaffPolicy(), STAFF_ORG_ID],
  ])('refuses a granted API key of an owner-capable member when %s', async (_, staffPolicy, organizationId) => {
    const outcome = await requireProbeAfterGuard({
      member: memberOf(organizationId, 'role-owner'),
      staffPolicy,
      onStaffHost: true,
      apiKey: true,
      keyGrant: true,
    });

    expect(outcome).toEqual(TENANT_KEY_ONLY);
  });

  it('rejects an API key of the staff organization whose owner is banned', async () => {
    const member = memberOf(STAFF_ORG_ID, 'role-owner');
    const banned = { ...member, user: { ...member.user, banned: true } };

    await expect(requireProbeAfterGuard({ member: banned, staffPolicy: staffRule, apiKey: true })).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
    });
  });

  it('rejects an API key of the staff organization whose owner left the organization', async () => {
    const run = requireProbeAfterGuard({
      member: memberOf(STAFF_ORG_ID, 'role-owner'),
      staffPolicy: staffRule,
      apiKey: true,
      ownerLeft: true,
    });

    await expect(run).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it.each([true, false])(
    'passes for an API key with an inherited scope of an owner-capable member of the instance operator organization, with the grant %s',
    async (keyGrant) => {
      const outcome = await requireProbeAfterGuard({
        member: memberOf(ORG_ID, 'role-owner', true),
        apiKey: true,
        keyGrant,
      });

      expect(outcome).toEqual(PASSED);
    },
  );
});

describe('UnifiedIdentityGuard — staff organization on the staff hostname', () => {
  function staffPolicyFor(isStaff = vi.fn((_candidate: StaffCandidate) => false)) {
    return { staffOrganizationId: () => STAFF_ORG_ID, isStaff };
  }

  const bothMemberships = () => ({ [ORG_ID]: makeMember(), [STAFF_ORG_ID]: makeStaffMember() });

  it('uses the staff membership for a staff member whose active organization is another one', async () => {
    const isStaff = vi.fn((_candidate: StaffCandidate) => false);
    const { guard, identitySetter, repo, rbacResolver } = makeGuard(null, null, {
      session: makeSession({ staffHost: true }),
      membersByOrganization: bothMemberships(),
      onStaffHost: true,
      staffPolicy: staffPolicyFor(isStaff),
    });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).resolves.toBe(true);

    expect(identitySetter).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: STAFF_ORG_ID, assignedRoleId: 'role-staff' }),
    );
    expect(rbacResolver.resolveEffectivePermissions).toHaveBeenCalledWith('role-staff', expect.anything());
    expect(isStaff).toHaveBeenCalledWith(expect.objectContaining({ memberOrganizationIds: [STAFF_ORG_ID] }));
    expect(repo.findOrganizationMember.mock.calls).toEqual([[USER_ID, STAFF_ORG_ID]]);
  });

  it('keeps the active organization for a user outside the staff organization', async () => {
    const { guard, identitySetter, repo } = makeGuard(null, null, {
      session: makeSession({ staffHost: true }),
      membersByOrganization: { [ORG_ID]: makeMember() },
      onStaffHost: true,
      staffPolicy: staffPolicyFor(),
    });

    await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

    expect(identitySetter).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_ID }));
    expect(repo.findOrganizationMember.mock.calls).toEqual([
      [USER_ID, STAFF_ORG_ID],
      [USER_ID, ORG_ID],
    ]);
  });

  it('keeps the active organization off the staff hostname', async () => {
    const { guard, identitySetter, repo } = makeGuard(null, null, {
      session: makeSession(),
      membersByOrganization: bothMemberships(),
      onStaffHost: false,
      staffPolicy: staffPolicyFor(),
    });

    await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

    expect(identitySetter).toHaveBeenCalledWith(expect.objectContaining({ organizationId: ORG_ID }));
    expect(repo.findOrganizationMember.mock.calls).toEqual([[USER_ID, ORG_ID]]);
  });

  it('makes no staff lookup when the policy names no staff organization', async () => {
    const { guard, repo } = makeGuard(null, null, {
      session: makeSession({ staffHost: true }),
      membersByOrganization: bothMemberships(),
      onStaffHost: true,
      staffPolicy: new NoStaffPolicy(),
    });

    await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

    expect(repo.findOrganizationMember.mock.calls).toEqual([[USER_ID, ORG_ID]]);
  });

  it('reads the membership once when the active organization is the staff organization', async () => {
    const session = makeSession({ staffHost: true, activeOrganizationId: STAFF_ORG_ID });
    const options = { session, onStaffHost: true, staffPolicy: staffPolicyFor() };
    const asMember = makeGuard(null, null, { ...options, membersByOrganization: bothMemberships() });
    const asStranger = makeGuard(null, null, { ...options, membersByOrganization: { [ORG_ID]: makeMember() } });

    await asMember.guard.canActivate(makeExecutionContext(SESSION_HEADERS));
    await expect(asStranger.guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(
      UnauthorizedException,
    );

    expect(asMember.identitySetter).toHaveBeenCalledWith(expect.objectContaining({ organizationId: STAFF_ORG_ID }));
    expect(asMember.repo.findOrganizationMember.mock.calls).toEqual([[USER_ID, STAFF_ORG_ID]]);
    expect(asStranger.repo.findOrganizationMember.mock.calls).toEqual([[USER_ID, STAFF_ORG_ID]]);
  });

  it('accepts a staff member whose session has no active organization', async () => {
    const { guard, identitySetter } = makeGuard(null, null, {
      session: makeSession({ staffHost: true, activeOrganizationId: null }),
      membersByOrganization: { [STAFF_ORG_ID]: makeStaffMember() },
      onStaffHost: true,
      staffPolicy: staffPolicyFor(),
    });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).resolves.toBe(true);

    expect(identitySetter).toHaveBeenCalledWith(expect.objectContaining({ organizationId: STAFF_ORG_ID }));
  });

  it('rejects with 401 a session with no active organization for a user outside the staff organization', async () => {
    const { guard, repo } = makeGuard(null, null, {
      session: makeSession({ staffHost: true, activeOrganizationId: null }),
      membersByOrganization: {},
      onStaffHost: true,
      staffPolicy: staffPolicyFor(),
    });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(UnauthorizedException);
    expect(repo.findOrganizationMember).toHaveBeenCalledTimes(1);
  });

  it('refuses the member of a deleted staff organization', async () => {
    const staffMember = makeStaffMember();
    staffMember.organization.deletedAt = new Date();
    const { guard } = makeGuard(null, null, {
      session: makeSession({ staffHost: true }),
      membersByOrganization: { [ORG_ID]: makeMember(), [STAFF_ORG_ID]: staffMember },
      onStaffHost: true,
      staffPolicy: staffPolicyFor(),
    });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(HttpException);
  });

  it('does not use the staff organization for an API key', async () => {
    const { guard, identitySetter, repo } = makeGuard(makeVerifyApiKeyResult(makeApiKey()), null, {
      membersByOrganization: bothMemberships(),
      onStaffHost: true,
      staffPolicy: staffPolicyFor(),
    });

    await guard.canActivate(makeExecutionContext());

    expect(identitySetter).toHaveBeenCalledWith(
      expect.objectContaining({ authType: AuthType.ApiKey, organizationId: ORG_ID }),
    );
    expect(repo.findOrganizationMember.mock.calls).toEqual([[USER_ID, ORG_ID]]);
  });

  describe('with a policy that passes each member of the staff organization', () => {
    const memberRule = () =>
      staffPolicyFor(vi.fn((candidate: StaffCandidate) => candidate.memberOrganizationIds.includes(STAFF_ORG_ID)));

    it('resolves the role of the staff organization with the operator audience for a staff member', async () => {
      const { guard, rbacResolver } = makeGuard(null, null, {
        session: makeSession({ staffHost: true }),
        membersByOrganization: bothMemberships(),
        onStaffHost: true,
        staffPolicy: memberRule(),
      });

      await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

      expect(rbacResolver.resolveEffectivePermissions.mock.calls).toEqual([['role-staff', { operatorAudience: true }]]);
    });

    it('gives no operator audience to a staff-organization role that holds no operator-scope key', async () => {
      const { guard, rbacResolver, identitySetter } = makeGuard(null, null, {
        session: makeSession({ staffHost: true }),
        membersByOrganization: bothMemberships(),
        onStaffHost: true,
        staffPolicy: memberRule(),
        staffRoleHoldsOperatorScope: false,
      });

      await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

      expect(rbacResolver.holdsOperatorScope).toHaveBeenCalledWith('role-staff');
      expect(rbacResolver.resolveEffectivePermissions.mock.calls).toEqual([['role-staff', { operatorAudience: false }]]);
      expect(identitySetter).toHaveBeenCalledWith(
        expect.objectContaining({ resolvesOperatorScope: false, staffRoleQualifies: false }),
      );
    });

    it('reads no staff role off the staff hostname or for a customer organization', async () => {
      const offHost = makeGuard(null, null, {
        session: makeSession(),
        membersByOrganization: bothMemberships(),
        onStaffHost: false,
        staffPolicy: memberRule(),
      });
      const customer = makeGuard(null, null, {
        session: makeSession({ staffHost: true }),
        membersByOrganization: { [ORG_ID]: makeMember() },
        onStaffHost: true,
        staffPolicy: memberRule(),
      });

      await offHost.guard.canActivate(makeExecutionContext(SESSION_HEADERS));
      await customer.guard.canActivate(makeExecutionContext(SESSION_HEADERS));

      expect(offHost.rbacResolver.holdsOperatorScope).not.toHaveBeenCalled();
      expect(customer.rbacResolver.holdsOperatorScope).not.toHaveBeenCalled();
    });

    it('gives no operator audience to the role of a customer organization', async () => {
      const { guard, rbacResolver } = makeGuard(null, null, {
        session: makeSession({ staffHost: true }),
        membersByOrganization: { [ORG_ID]: makeMember() },
        onStaffHost: true,
        staffPolicy: memberRule(),
      });

      await guard.canActivate(makeExecutionContext(SESSION_HEADERS));

      expect(rbacResolver.resolveEffectivePermissions.mock.calls).toEqual([
        ['role-member', { operatorAudience: false }],
      ]);
    });
  });
});

describe('UnifiedIdentityGuard — session-only path', () => {
  it('keeps the session-only path open for a member of a suspended organization and still rejects a banned user there', async () => {
    const member = makeMember();
    member.organization.suspendedAt = new Date();

    const open = makeGuard(null, member, { session: makeSession(), sessionOnly: true });
    await expect(open.guard.canActivate(makeExecutionContext(SESSION_HEADERS))).resolves.toBe(true);

    const banned = makeGuard(null, member, {
      session: makeSession(),
      sessionOnly: true,
      bannedUser: { banned: true, banExpires: null },
    });
    await expect(banned.guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toMatchObject({
      status: HttpStatus.FORBIDDEN,
    });
  });

  it('rejects a banned user via rejectIfBanned and exercises prisma.user.findUnique', async () => {
    const { guard, prisma } = makeGuard(null, makeMember(), {
      session: makeSession(),
      sessionOnly: true,
      bannedUser: { banned: true, banExpires: null },
    });

    await expect(guard.canActivate(makeExecutionContext(SESSION_HEADERS))).rejects.toThrow(HttpException);
    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { id: USER_ID },
      select: { banned: true, banExpires: true },
    });
  });

  function makeSessionOnlyGuard(
    session: {
      session: { createdAt: Date; ssoProviderId?: string; id?: string; token?: string };
      user: { id: string; email: string; firstName: string | null; lastName: string | null };
    } | null,
    realContext?: ContextService,
  ) {
    const resolved = session === null ? null : { session: {}, ...session };
    const authClient = { api: { getSession: vi.fn().mockResolvedValue(resolved), verifyApiKey: vi.fn() } };
    const prisma = { user: { findUnique: vi.fn().mockResolvedValue({ banned: false, banExpires: null }) } };
    const reflector = {
      getAllAndOverride: vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true),
    } as unknown as Reflector;
    const sessionUserSetter = vi.fn();
    const sessionOnlyFactsSetter = vi.fn();
    const currentSessionSetter = vi.fn();
    const stubContext = {};
    Object.defineProperty(stubContext, 'currentSession', { set: currentSessionSetter, configurable: true });
    Object.defineProperty(stubContext, 'sessionUser', { set: sessionUserSetter, configurable: true });
    Object.defineProperty(stubContext, 'sessionOnlyFacts', { set: sessionOnlyFactsSetter, configurable: true });
    const contextService = realContext ?? stubContext;
    const logger = { error: vi.fn(), warn: vi.fn() };
    const guard = new UnifiedIdentityGuard(
      authClient as any,
      {} as any,
      prisma as any,
      reflector,
      contextService as any,
      {} as any,
      makeOperatorAudience(),
      { get: vi.fn() } as any,
      logger as any,
    );
    return { guard, sessionUserSetter, sessionOnlyFactsSetter, currentSessionSetter };
  }

  it('populates contextService.sessionUser from the session', async () => {
    const { guard, sessionUserSetter } = makeSessionOnlyGuard({
      session: { createdAt: SESSION_CREATED_AT },
      user: { id: USER_ID, email: 'me@example.com', firstName: 'Ada', lastName: 'Lovelace' },
    });

    const result = await guard.canActivate(makeExecutionContext({}));

    expect(result).toBe(true);
    expect(sessionUserSetter).toHaveBeenCalledWith({
      id: USER_ID,
      email: 'me@example.com',
      firstName: 'Ada',
      lastName: 'Lovelace',
    });
  });

  it('coalesces null name columns on legacy users to empty strings', async () => {
    const { guard, sessionUserSetter } = makeSessionOnlyGuard({
      session: { createdAt: SESSION_CREATED_AT },
      user: { id: USER_ID, email: 'me@example.com', firstName: null, lastName: null },
    });

    const result = await guard.canActivate(makeExecutionContext({}));

    expect(result).toBe(true);
    expect(sessionUserSetter).toHaveBeenCalledWith({
      id: USER_ID,
      email: 'me@example.com',
      firstName: '',
      lastName: '',
    });
  });

  it('stores the start and the SSO provider of the session for a route that binds no identity', async () => {
    const { guard, sessionOnlyFactsSetter } = makeSessionOnlyGuard({
      session: { createdAt: SESSION_CREATED_AT, ssoProviderId: 'org-staff' },
      user: { id: USER_ID, email: 'me@example.com', firstName: 'Ada', lastName: 'Lovelace' },
    });

    await guard.canActivate(makeExecutionContext({}));

    expect(sessionOnlyFactsSetter).toHaveBeenCalledWith({
      sessionProviderId: 'org-staff',
      sessionCreatedAt: SESSION_CREATED_AT,
    });
  });

  it('stores a null provider for a session that no SSO provider created', async () => {
    const { guard, sessionOnlyFactsSetter } = makeSessionOnlyGuard({
      session: { createdAt: SESSION_CREATED_AT },
      user: { id: USER_ID, email: 'me@example.com', firstName: 'Ada', lastName: 'Lovelace' },
    });

    await guard.canActivate(makeExecutionContext({}));

    expect(sessionOnlyFactsSetter).toHaveBeenCalledWith({
      sessionProviderId: null,
      sessionCreatedAt: SESSION_CREATED_AT,
    });
  });

  it('binds the id and token of the resolved session to the request context', async () => {
    const { guard, currentSessionSetter } = makeSessionOnlyGuard({
      session: { createdAt: SESSION_CREATED_AT, id: 'sess-a', token: 'tok-a' },
      user: { id: USER_ID, email: 'me@example.com', firstName: 'Ada', lastName: 'Lovelace' },
    });

    await guard.canActivate(makeExecutionContext({}));

    expect(currentSessionSetter).toHaveBeenCalledOnce();
    expect(currentSessionSetter).toHaveBeenCalledWith({ id: 'sess-a', token: 'tok-a' });
  });

  it('makes the bound session readable from a real context service within the request scope', async () => {
    const contextService = new ContextService(new DesignationOperatorPolicy());
    const { guard } = makeSessionOnlyGuard(
      {
        session: { createdAt: SESSION_CREATED_AT, id: 'sess-a', token: 'tok-a' },
        user: { id: USER_ID, email: 'me@example.com', firstName: 'Ada', lastName: 'Lovelace' },
      },
      contextService,
    );

    const bound = await new Promise<unknown>((resolve, reject) => {
      contextService.run({ requestId: 'req-1' }, () => {
        guard
          .canActivate(makeExecutionContext({}))
          .then(() => resolve(contextService.requireCurrentSession), reject);
      });
    });

    expect(bound).toEqual({ id: 'sess-a', token: 'tok-a' });
    contextService.run({ requestId: 'req-2' }, () => {
      expect(() => contextService.requireCurrentSession).toThrow(UnauthorizedException);
    });
  });

  it('rejects when no valid session exists', async () => {
    const { guard } = makeSessionOnlyGuard(null);

    await expect(guard.canActivate(makeExecutionContext({}))).rejects.toThrow(UnauthorizedException);
  });
});

// Regression (BROKKR-API-J9): `@CurrentSessionUser()` reads `req.user`, so every
// auth branch must populate it or downstream handlers throw a TypeError.
describe('UnifiedIdentityGuard — req.user population', () => {
  it('populates req.user with the coalesced session user on the session-only branch', async () => {
    const { guard } = makeGuard(null, makeMember(), { session: makeSession(), sessionOnly: true });
    const { context, request } = makeContextWithRequest(SESSION_HEADERS);

    await guard.canActivate(context);

    expect(request.user).toEqual({
      id: USER_ID,
      email: 'test@example.com',
      firstName: '',
      lastName: '',
    });
  });

  it('populates req.user on the default session branch', async () => {
    const { guard } = makeGuard(null, makeMember(), { session: makeSession() });
    const { context, request } = makeContextWithRequest(SESSION_HEADERS);

    await guard.canActivate(context);

    expect(request.user).toEqual(makeSession().user);
  });

  it('populates req.user on the API-key branch', async () => {
    const { guard } = makeGuard(makeVerifyApiKeyResult(makeApiKey()));
    const { context, request } = makeContextWithRequest({ 'x-api-key': 'test_key_value' });

    await guard.canActivate(context);

    expect(request.user?.id).toBe(USER_ID);
  });
});
