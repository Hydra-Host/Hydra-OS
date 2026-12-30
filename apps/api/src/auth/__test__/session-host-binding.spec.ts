// Proves: the identity guard accepts a session only on the hostname that created it, and the hub stamps a session from the request fact.
// Setup: the guard with a stub auth client and a stub context service, built as in unified-identity.guard.spec.ts.
import { UnauthorizedException } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { OrganizationMembershipRole } from '@repo/database';
import { ContextService } from 'src/common/context/context.service';
import { EmailQueueService } from 'src/email/email-queue.service';
import { EmailService } from 'src/email/email.service';
import { EventLogService } from 'src/event-log/event-log.service';
import { OrganizationSsoRepository } from 'src/organizations/sso/organization-sso.repository';
import { SsoClaimRules } from 'src/organizations/sso/sso-claim-rules';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { OperatorAudienceService } from '../../common/authz/operator-audience';
import { DesignationOperatorPolicy } from '../../common/authz/operator-policy';
import { NoStaffPolicy } from '../../common/authz/staff-policy';
import { STAFF_HOST, type StaffHost } from '../../common/staff-host';
import { AUTH_CLIENT_INJECT, buildAuthClient } from '../auth-client.module';
import { IS_SESSION_ONLY_KEY } from '../decorators/session-only.decorator';
import { EmailDomainPolicyService } from '../email-domain-policy.service';
import { SsoProvisioningService } from '../sso-provisioning.service';
import { UnifiedIdentityGuard } from '../unified-identity.guard';
import { makeContextWithRequest } from './guard-test-helpers';

const ORG_ID = 'org-1';
const USER_ID = 'user-1';
const SESSION_HEADERS = { cookie: 'better-auth.session_token=abc' };
const API_KEY_HEADERS = { 'x-api-key': 'test_key_value' };

function sessionWith(stamp: { staffHost?: boolean | null } = {}) {
  return {
    session: { activeOrganizationId: ORG_ID, createdAt: new Date('2026-11-01T00:00:00Z'), ...stamp },
    user: { id: USER_ID, name: 'Test User', email: 'test@example.com' },
  };
}

function makeGuard(opts: { session?: ReturnType<typeof sessionWith>; onStaffHost: boolean; sessionOnly?: boolean }) {
  const authClient = {
    api: {
      getSession: vi.fn().mockResolvedValue(opts.session ?? null),
      verifyApiKey: vi.fn().mockResolvedValue({
        valid: true,
        error: null,
        key: { id: 'key-1', referenceId: USER_ID, name: 'Test Key' },
      }),
    },
  };
  const repo = {
    findStrictSsoGate: vi.fn().mockResolvedValue(null),
    findOrganizationMember: vi.fn().mockResolvedValue({
      role: OrganizationMembershipRole.Member,
      assignedRoleId: 'role-member',
      user: { id: USER_ID, banned: false, banExpires: null },
      organization: { id: ORG_ID, deletedAt: null, isInstanceOperator: false },
    }),
  };
  const prisma = {
    user: { findUnique: vi.fn().mockResolvedValue(null) },
    apiKey: { findUnique: vi.fn().mockResolvedValue({ organizationId: ORG_ID, permissions: null, enabled: true }) },
  };
  const reflector = {
    getAllAndOverride: vi.fn((key: unknown) => Boolean(opts.sessionOnly) && key === IS_SESSION_ONLY_KEY),
  };
  const identitySetter = vi.fn();
  const sessionUserSetter = vi.fn();
  const contextService = { onStaffHost: opts.onStaffHost };
  Object.defineProperty(contextService, 'identity', { set: identitySetter, configurable: true });
  Object.defineProperty(contextService, 'sessionUser', { set: sessionUserSetter, configurable: true });

  const guard = new UnifiedIdentityGuard(
    authClient as never,
    repo as never,
    prisma as never,
    reflector as never,
    contextService as never,
    { resolveEffectivePermissions: vi.fn().mockResolvedValue(new Set<string>()) } as never,
    new OperatorAudienceService(new DesignationOperatorPolicy(), new NoStaffPolicy()),
    { get: vi.fn() } as never,
    { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() } as never,
  );

  return { guard, authClient, repo, identitySetter, sessionUserSetter };
}

function activate(guard: UnifiedIdentityGuard, headers: Record<string, string> = SESSION_HEADERS) {
  return guard.canActivate(makeContextWithRequest(headers).context);
}

describe('UnifiedIdentityGuard session hostname', () => {
  it('refuses a staff hostname session on the customer hostname', async () => {
    const { guard, repo } = makeGuard({ session: sessionWith({ staffHost: true }), onStaffHost: false });

    await expect(activate(guard)).rejects.toThrow(UnauthorizedException);
    expect(repo.findOrganizationMember).not.toHaveBeenCalled();
  });

  it('refuses a customer hostname session on the staff hostname', async () => {
    const { guard, repo } = makeGuard({ session: sessionWith({ staffHost: false }), onStaffHost: true });

    await expect(activate(guard)).rejects.toThrow(UnauthorizedException);
    expect(repo.findOrganizationMember).not.toHaveBeenCalled();
  });

  it('accepts a session on its own hostname', async () => {
    const onStaff = makeGuard({ session: sessionWith({ staffHost: true }), onStaffHost: true });
    const onCustomer = makeGuard({ session: sessionWith({ staffHost: false }), onStaffHost: false });

    await expect(activate(onStaff.guard)).resolves.toBe(true);
    await expect(activate(onCustomer.guard)).resolves.toBe(true);
    expect(onStaff.identitySetter).toHaveBeenCalledTimes(1);
    expect(onCustomer.identitySetter).toHaveBeenCalledTimes(1);
  });

  it.each([{ stamp: {} }, { stamp: { staffHost: null } }])(
    'treats a session with no stamp as a session of the customer hostname: $stamp',
    async ({ stamp }) => {
      const onCustomer = makeGuard({ session: sessionWith(stamp), onStaffHost: false });
      const onStaff = makeGuard({ session: sessionWith(stamp), onStaffHost: true });

      await expect(activate(onCustomer.guard)).resolves.toBe(true);
      await expect(activate(onStaff.guard)).rejects.toThrow(UnauthorizedException);
    },
  );

  it('applies the rule to a session-only route', async () => {
    const mismatch = makeGuard({ session: sessionWith({ staffHost: true }), onStaffHost: false, sessionOnly: true });
    const match = makeGuard({ session: sessionWith({ staffHost: true }), onStaffHost: true, sessionOnly: true });

    await expect(activate(mismatch.guard)).rejects.toThrow(UnauthorizedException);
    expect(mismatch.sessionUserSetter).not.toHaveBeenCalled();
    await expect(activate(match.guard)).resolves.toBe(true);
    expect(match.sessionUserSetter).toHaveBeenCalledTimes(1);
  });

  it('does not read a session for an API key request', async () => {
    const { guard, authClient, identitySetter } = makeGuard({ onStaffHost: true });

    await expect(activate(guard, API_KEY_HEADERS)).resolves.toBe(true);
    expect(authClient.api.getSession).not.toHaveBeenCalled();
    expect(identitySetter).toHaveBeenCalledTimes(1);
  });
});

describe('buildAuthClient staff hostname wiring', () => {
  const staff: StaffHost = {
    origin: 'https://staff.example.com',
    host: 'staff.example.com',
    protocol: 'https',
    customerBaseUrl: 'https://app.example.com',
  };
  const sessionFixture = {
    id: 'session-1',
    userId: USER_ID,
    token: 'token-1',
    expiresAt: new Date('2026-11-08T00:00:00Z'),
    createdAt: new Date('2026-11-01T00:00:00Z'),
    updatedAt: new Date('2026-11-01T00:00:00Z'),
  };

  function buildClient(staffHost?: StaffHost | null) {
    const prismaClient = new PrismaClient({
      adapter: new PrismaPg({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' }),
    });
    Object.defineProperty(prismaClient, 'user', { value: { findUnique: vi.fn().mockResolvedValue(null) } });
    Object.defineProperty(prismaClient, 'member', { value: { findMany: vi.fn().mockResolvedValue([]) } });
    const contextService = { onStaffHost: false, requestFields: vi.fn(() => ({})), requestId: null };
    const emailService = { canDeliver: () => true };
    const authClient = buildAuthClient(
      prismaClient,
      emailService,
      { enqueue: vi.fn(async () => {}) },
      null,
      { provision: vi.fn(async () => {}) },
      { recordBestEffort: vi.fn(async () => {}) } as never,
      contextService as never,
      { findStrictByBreakGlassUser: vi.fn(async () => []), findOrganizationIdOfProvider: vi.fn(async () => null) },
      staffHost,
    );
    const stamp = async () => {
      const result = await authClient.options.databaseHooks?.session?.create?.before?.(sessionFixture, null);
      return result && typeof result === 'object' ? result.data : undefined;
    };
    return { authClient, contextService, stamp };
  }

  beforeEach(() => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('gives the auth client the staff host with the customer base URL as the fallback', () => {
    const { authClient } = buildClient(staff);

    expect(authClient.options.baseURL).toEqual({
      allowedHosts: ['staff.example.com'],
      fallback: 'https://app.example.com',
      protocol: 'https',
    });
  });

  it('stamps a session from the hostname fact of the request context', async () => {
    const { contextService, stamp } = buildClient(staff);

    contextService.onStaffHost = true;
    await expect(stamp()).resolves.toMatchObject({ staffHost: true });
    contextService.onStaffHost = false;
    await expect(stamp()).resolves.toMatchObject({ staffHost: false });
  });

  it('injects one token for each parameter of buildAuthClient, in order', () => {
    expect(AUTH_CLIENT_INJECT).toEqual([
      PrismaClient,
      EmailService,
      EmailQueueService,
      'AUTH_SESSION_CACHE',
      SsoProvisioningService,
      EventLogService,
      ContextService,
      OrganizationSsoRepository,
      STAFF_HOST,
      EmailDomainPolicyService,
      SsoClaimRules,
    ]);
  });

  it.each<{ staffHost: StaffHost | null | undefined }>([{ staffHost: null }, { staffHost: undefined }])(
    'sets no base URL and stamps no session when the hub has no staff hostname: $staffHost',
    async ({ staffHost }) => {
      const { authClient, contextService, stamp } = buildClient(staffHost);

      contextService.onStaffHost = true;

      expect(authClient.options.baseURL).toBeUndefined();
      await expect(stamp()).resolves.toMatchObject({ staffHost: false });
    },
  );
});
