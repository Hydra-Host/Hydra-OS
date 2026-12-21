import { HttpException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { Test } from '@nestjs/testing';
import { SSO_SESSION_REQUIRED_ERROR } from '@repo/api-client';
import { RbacResolverService } from '@repo/auth/rbac';
import { OrganizationMembershipRole } from '@repo/database';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { NoStaffPolicy } from 'src/common/authz/staff-policy';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { AuthRepository } from '../auth.repo';
import { IS_SESSION_ONLY_KEY } from '../decorators/session-only.decorator';
import { AuthType, IdentityContext } from '../identity-context';
import { SSO_SESSION_REQUIRED_MESSAGE } from '../identity-guards';
import { UnifiedIdentityGuard } from '../unified-identity.guard';

const STRICT_ORG_ID = 'org-strict';
const OTHER_ORG_ID = 'org-other';
const USER_ID = 'user-1';
const BREAK_GLASS_USER_ID = 'user-9';
const SESSIONS_VALID_FROM = new Date('2026-03-01T00:00:00.000Z');
const STRICT_GATE = {
  providerId: 'org-acme',
  breakGlassUserId: BREAK_GLASS_USER_ID,
  sessionsValidFrom: SESSIONS_VALID_FROM,
};

interface SessionOptions {
  userId?: string;
  activeOrganizationId?: string;
  ssoProviderId?: string | null;
  createdAt?: Date;
}

async function makeGuard({ sessionOnly = false, session = {} }: { sessionOnly?: boolean; session?: SessionOptions }) {
  const now = new Date();
  const userId = session.userId ?? USER_ID;
  const activeOrganizationId = session.activeOrganizationId ?? STRICT_ORG_ID;

  const authClient = {
    handler: vi.fn(),
    api: {
      verifyApiKey: vi.fn().mockResolvedValue({
        valid: true,
        error: null,
        key: {
          id: 'key-1',
          key: 'brk_test_key',
          referenceId: userId,
          name: 'Test Key',
          enabled: true,
          permissions: null,
          metadata: { organizationId: STRICT_ORG_ID },
        },
      }),
      getSession: vi.fn().mockResolvedValue({
        session: {
          activeOrganizationId,
          ssoProviderId: session.ssoProviderId ?? null,
          createdAt: session.createdAt ?? now,
        },
        user: { id: userId, email: 'alice@example.com', firstName: 'Alice', lastName: 'Example' },
      }),
    },
  };

  const prisma = {
    user: { findUnique: vi.fn().mockResolvedValue({ banned: false, banExpires: null }) },
    apiKey: { findUnique: vi.fn().mockResolvedValue({ organizationId: STRICT_ORG_ID, permissions: null, enabled: true }) },
  };

  const repo = {
    findOrganizationMember: vi.fn(async (memberUserId: string, organizationId: string) => ({
      id: 'member-1',
      userId: memberUserId,
      organizationId,
      role: OrganizationMembershipRole.Member,
      assignedRoleId: 'role-member',
      createdAt: now,
      updatedAt: now,
      user: { id: memberUserId, name: 'Alice', email: 'alice@example.com', banned: false, banExpires: null },
      organization: {
        id: organizationId,
        name: 'Example Org',
        slug: 'example-org',
        logo: null,
        metadata: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
        members: [],
      },
    })),
    findStrictSsoGate: vi.fn(async (organizationId: string) =>
      organizationId === STRICT_ORG_ID ? STRICT_GATE : null,
    ),
  };
  const rbacResolver = { resolveEffectivePermissions: vi.fn().mockResolvedValue(new Set(['device:read'])) };
  const reflector = {
    getAllAndOverride: vi.fn((key: string) => key === IS_SESSION_ONLY_KEY && sessionOnly),
  };
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() };

  const identities: IdentityContext[] = [];
  const contextService = {
    set identity(value: IdentityContext) {
      identities.push(value);
    },
    set sessionUser(_value: unknown) {},
  };

  const moduleRef = await Test.createTestingModule({
    providers: [
      UnifiedIdentityGuard,
      { provide: 'AUTH_CLIENT', useValue: authClient },
      { provide: AuthRepository, useValue: repo },
      { provide: PrismaClient, useValue: prisma },
      { provide: Reflector, useValue: reflector },
      { provide: ContextService, useValue: contextService },
      { provide: RbacResolverService, useValue: rbacResolver },
      {
        provide: OperatorAudienceService,
        useValue: new OperatorAudienceService(new DesignationOperatorPolicy(), new NoStaffPolicy()),
      },
      { provide: ConfigService, useValue: { get: vi.fn() } },
      { provide: `LoggerService${UnifiedIdentityGuard.name}`, useValue: logger },
    ],
  }).compile();

  return { guard: moduleRef.get(UnifiedIdentityGuard), repo, rbacResolver, identities };
}

function makeContext(headers: Record<string, string> = {}) {
  return new ExecutionContextHost([{ headers }]);
}

async function refusalOf(attempt: Promise<boolean>): Promise<HttpException | null> {
  try {
    await attempt;
    return null;
  } catch (error) {
    return error instanceof HttpException ? error : null;
  }
}

describe('UnifiedIdentityGuard strict sso session gate', () => {
  it('does not read the strict gate on a session-only route', async () => {
    const { guard, repo } = await makeGuard({ sessionOnly: true });

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);

    expect(repo.findStrictSsoGate).not.toHaveBeenCalled();
  });

  it('refuses a session with no provider id in a strict organization and resolves no permissions', async () => {
    const { guard, rbacResolver, identities } = await makeGuard({});

    const error = await refusalOf(guard.canActivate(makeContext()));

    expect(error?.getStatus()).toBe(403);
    expect(error?.getResponse()).toEqual({
      statusCode: 403,
      message: SSO_SESSION_REQUIRED_MESSAGE,
      error: SSO_SESSION_REQUIRED_ERROR,
    });
    expect(rbacResolver.resolveEffectivePermissions).not.toHaveBeenCalled();
    expect(identities).toHaveLength(0);
  });

  it('refuses a session of the provider of another organization', async () => {
    const { guard, identities } = await makeGuard({ session: { ssoProviderId: 'org-elsewhere' } });

    const error = await refusalOf(guard.canActivate(makeContext()));

    expect(error?.getResponse()).toMatchObject({ statusCode: 403, error: SSO_SESSION_REQUIRED_ERROR });
    expect(identities).toHaveLength(0);
  });

  it('accepts a session of the provider', async () => {
    const { guard, identities } = await makeGuard({ session: { ssoProviderId: 'org-acme' } });

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);

    expect(identities).toHaveLength(1);
    expect(identities[0].authType).toBe(AuthType.Session);
  });

  it('refuses a session of the provider that started before the validity bound of the provider', async () => {
    const createdAt = new Date(SESSIONS_VALID_FROM.getTime() - 1);
    const { guard, rbacResolver, identities } = await makeGuard({ session: { ssoProviderId: 'org-acme', createdAt } });

    const error = await refusalOf(guard.canActivate(makeContext()));

    expect(error?.getResponse()).toEqual({
      statusCode: 403,
      message: SSO_SESSION_REQUIRED_MESSAGE,
      error: SSO_SESSION_REQUIRED_ERROR,
    });
    expect(rbacResolver.resolveEffectivePermissions).not.toHaveBeenCalled();
    expect(identities).toHaveLength(0);
  });

  it('accepts a session of the provider that started at the validity bound of the provider', async () => {
    const { guard, identities } = await makeGuard({
      session: { ssoProviderId: 'org-acme', createdAt: SESSIONS_VALID_FROM },
    });

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);

    expect(identities).toHaveLength(1);
  });

  it('accepts a session of the break-glass account that the provider stamped before the validity bound', async () => {
    const createdAt = new Date(SESSIONS_VALID_FROM.getTime() - 1);
    const { guard, identities } = await makeGuard({
      session: { userId: BREAK_GLASS_USER_ID, ssoProviderId: 'org-acme', createdAt },
    });

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);

    expect(identities[0].authType).toBe(AuthType.Session);
  });

  it('accepts a password session of the break-glass account', async () => {
    const { guard, identities } = await makeGuard({ session: { userId: BREAK_GLASS_USER_ID } });

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);

    expect(identities[0].authType).toBe(AuthType.Session);
  });

  it('accepts a password session of the same user in an organization that is not strict', async () => {
    const { guard, repo, identities } = await makeGuard({ session: { activeOrganizationId: OTHER_ORG_ID } });

    await expect(guard.canActivate(makeContext())).resolves.toBe(true);

    expect(repo.findStrictSsoGate).toHaveBeenCalledExactlyOnceWith(OTHER_ORG_ID);
    expect(identities[0].organizationId).toBe(OTHER_ORG_ID);
  });

  it('does not read the strict gate for an API key', async () => {
    const { guard, repo, identities } = await makeGuard({});

    await expect(guard.canActivate(makeContext({ 'x-api-key': 'brk_test_key' }))).resolves.toBe(true);

    expect(repo.findStrictSsoGate).not.toHaveBeenCalled();
    expect(identities[0].authType).toBe(AuthType.ApiKey);
  });
});
