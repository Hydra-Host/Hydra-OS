import type { SsoProvider } from '@repo/database';
import { createPrismaClient } from '@repo/database';
import {
  rejectSsoOrganizationSlugRequest,
  rejectSsoSignUpRequest,
  rejectUnavailableSharedSsoCallback,
  rejectUnavailableSsoCallback,
  rejectUnavailableSsoSignIn,
} from '@repo/sso';
import { APIError } from 'better-auth/api';
import { describe, expect, it, vi } from 'vitest';
import { runBeforeHook } from '../before-hooks';
import { createAuthClient } from '../index';
import { buildDatabase, PEPPER, providerRow, type Tables } from './sso-fake-database';

const verificationValue = (data: Record<string, unknown>) => ({ value: JSON.stringify(data) });

const idleContext = () => ({ internalAdapter: { findVerificationValue: vi.fn() } });

const providerFixture = (overrides: Partial<SsoProvider> = {}): SsoProvider => ({
  id: 'sso-1',
  issuer: 'https://idp.example.com',
  domain: 'example.com',
  oidcConfig: null,
  samlConfig: null,
  providerId: 'org-1',
  userId: null,
  organizationId: 'org-1',
  enabled: true,
  required: false,
  exactDomain: false,
  defaultRoleId: null,
  domainVerificationToken: 'token-1',
  domainVerifiedAt: new Date(),
  domainSupersededAt: null,
  rolesClaimName: null,
  strict: false,
  breakGlassUserId: null,
  demoteOnMissingClaim: false,
  sessionsValidFrom: new Date(),
  lastRoleSyncVerifiedAt: null,
  lastRoleSyncClaimValue: null,
  lastRoleSyncResolvedRoleId: null,
  createdAt: new Date(),
  updatedAt: new Date(),
  ...overrides,
});

const buildPrisma = (ssoProvider: { findUnique?: ReturnType<typeof vi.fn>; findMany?: ReturnType<typeof vi.fn> }) => {
  const prismaClient = createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });
  Object.defineProperty(prismaClient, 'ssoProvider', {
    value: {
      findUnique: ssoProvider.findUnique ?? vi.fn().mockResolvedValue(null),
      findMany: ssoProvider.findMany ?? vi.fn().mockResolvedValue([]),
    },
  });
  return prismaClient;
};

describe('rejectUnavailableSsoSignIn', () => {
  it('rejects a disabled provider resolved by providerId', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ enabled: false }));
    const prismaClient = buildPrisma({ findUnique });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { providerId: 'org-1' })).rejects.toBeInstanceOf(APIError);
    await expect(rejectUnavailableSsoSignIn(prismaClient, { providerId: 'org-1' })).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
    expect(findUnique).toHaveBeenCalledWith({ where: { providerId: 'org-1' } });
  });

  it('rejects a provider whose domain is not verified, even when enabled', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ domainVerifiedAt: null }));
    const prismaClient = buildPrisma({ findUnique });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { providerId: 'org-1' })).rejects.toMatchObject({
      status: 'FORBIDDEN',
      body: { message: 'SSO domain has not been verified for this provider' },
    });
  });

  it('allows an enabled verified provider resolved by providerId and pins nothing', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture());
    const prismaClient = buildPrisma({ findUnique });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { providerId: 'org-1' })).resolves.toBeNull();
  });

  it('rejects a disabled provider resolved by email domain', async () => {
    const findMany = vi.fn().mockResolvedValue([providerFixture({ enabled: false })]);
    const prismaClient = buildPrisma({ findMany });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { email: 'user@example.com' })).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
  });

  it('rejects a disabled provider resolved by subdomain', async () => {
    const findMany = vi.fn().mockResolvedValue([providerFixture({ enabled: false })]);
    const prismaClient = buildPrisma({ findMany });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { email: 'user@corp.example.com' })).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
  });

  it('rejects an email-routed sign-in when the only claim on the domain is unverified', async () => {
    const findMany = vi.fn().mockResolvedValue([providerFixture({ domainVerifiedAt: null })]);
    const prismaClient = buildPrisma({ findMany });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { email: 'user@example.com' })).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
  });

  it('pins the verified provider when an unverified claim shares the domain', async () => {
    const squatter = providerFixture({ providerId: 'org-squatter', domainVerifiedAt: null });
    const owner = providerFixture({ providerId: 'org-owner' });
    const prismaClient = buildPrisma({ findMany: vi.fn().mockResolvedValue([squatter, owner]) });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { email: 'user@example.com' })).resolves.toBe('org-owner');
  });

  it('prefers the longest verified domain match', async () => {
    const parent = providerFixture({ providerId: 'org-parent', domain: 'example.com' });
    const child = providerFixture({ providerId: 'org-child', domain: 'eu.example.com' });
    const prismaClient = buildPrisma({ findMany: vi.fn().mockResolvedValue([parent, child]) });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { domain: 'eu.example.com' })).resolves.toBe('org-child');
  });

  it('answers NOT_FOUND for a domain-routed sign-in when no provider matches', async () => {
    const prismaClient = buildPrisma({});
    await expect(rejectUnavailableSsoSignIn(prismaClient, { email: 'user@unknown.com' })).rejects.toMatchObject({
      status: 'NOT_FOUND',
      body: { message: 'No SSO provider is configured for this email domain' },
    });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { domain: 'unknown.com' })).rejects.toMatchObject({
      status: 'NOT_FOUND',
    });
  });

  it('answers NOT_FOUND for a subdomain email when the one provider on the parent domain is exact', async () => {
    const findMany = vi.fn().mockResolvedValue([providerFixture({ exactDomain: true })]);
    const prismaClient = buildPrisma({ findMany });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { email: 'user@corp.example.com' })).rejects.toMatchObject({
      status: 'NOT_FOUND',
    });
  });

  it('pins an exact provider for an email on the domain itself', async () => {
    const findMany = vi.fn().mockResolvedValue([providerFixture({ exactDomain: true })]);
    const prismaClient = buildPrisma({ findMany });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { email: 'user@example.com' })).resolves.toBe('org-1');
  });

  it('pins the subdomain provider when the parent provider is exact', async () => {
    const parent = providerFixture({ providerId: 'org-parent', domain: 'example.com', exactDomain: true });
    const child = providerFixture({ providerId: 'org-child', domain: 'eu.example.com' });
    const prismaClient = buildPrisma({ findMany: vi.fn().mockResolvedValue([parent, child]) });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { email: 'user@eu.example.com' })).resolves.toBe(
      'org-child',
    );
  });

  it('allows sign-in without querying when the body carries no identifier', async () => {
    const findUnique = vi.fn();
    const findMany = vi.fn();
    const prismaClient = buildPrisma({ findUnique, findMany });
    await expect(rejectUnavailableSsoSignIn(prismaClient, {})).resolves.toBeNull();
    await expect(rejectUnavailableSsoSignIn(prismaClient, undefined)).resolves.toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });
});

describe('rejectSsoSignUpRequest', () => {
  it('rejects a sign-in body carrying requestSignUp: true', () => {
    expect(() => rejectSsoSignUpRequest({ providerId: 'org-1', requestSignUp: true })).toThrow(APIError);
    try {
      rejectSsoSignUpRequest({ providerId: 'org-1', requestSignUp: true });
    } catch (error) {
      expect(error).toMatchObject({ status: 'FORBIDDEN' });
    }
  });

  it('allows a sign-in body without requestSignUp', () => {
    expect(() => rejectSsoSignUpRequest({ providerId: 'org-1' })).not.toThrow();
    expect(() => rejectSsoSignUpRequest({ providerId: 'org-1', requestSignUp: false })).not.toThrow();
    expect(() => rejectSsoSignUpRequest(undefined)).not.toThrow();
  });
});

describe('rejectSsoOrganizationSlugRequest', () => {
  it('rejects a sign-in body carrying organizationSlug', () => {
    expect(() => rejectSsoOrganizationSlugRequest({ organizationSlug: 'acme' })).toThrow(APIError);
    try {
      rejectSsoOrganizationSlugRequest({ organizationSlug: 'acme' });
    } catch (error) {
      expect(error).toMatchObject({ status: 'FORBIDDEN' });
    }
  });

  it('allows a sign-in body without organizationSlug', () => {
    expect(() => rejectSsoOrganizationSlugRequest({ providerId: 'org-1' })).not.toThrow();
    expect(() => rejectSsoOrganizationSlugRequest({ email: 'user@example.com' })).not.toThrow();
    expect(() => rejectSsoOrganizationSlugRequest(undefined)).not.toThrow();
  });
});

describe('rejectUnavailableSharedSsoCallback', () => {
  it('rejects when the state-resolved provider is disabled', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ enabled: false }));
    const prismaClient = buildPrisma({ findUnique });
    const findVerificationValue = vi.fn().mockResolvedValue(verificationValue({ ssoProviderId: 'org-1' }));
    await expect(
      rejectUnavailableSharedSsoCallback(prismaClient, { state: 'state-token' }, findVerificationValue),
    ).rejects.toMatchObject({ status: 'FORBIDDEN' });
    expect(findVerificationValue).toHaveBeenCalledWith('state-token');
    expect(findUnique).toHaveBeenCalledWith({ where: { providerId: 'org-1' } });
  });

  it('rejects when the state-resolved provider has an unverified domain', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ domainVerifiedAt: null }));
    const prismaClient = buildPrisma({ findUnique });
    const findVerificationValue = vi.fn().mockResolvedValue(verificationValue({ ssoProviderId: 'org-1' }));
    await expect(
      rejectUnavailableSharedSsoCallback(prismaClient, { state: 'state-token' }, findVerificationValue),
    ).rejects.toMatchObject({ status: 'FORBIDDEN' });
  });

  it('allows a callback for an enabled, verified provider resolved through state, and returns the resolved providerId', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture());
    const prismaClient = buildPrisma({ findUnique });
    const findVerificationValue = vi.fn().mockResolvedValue(verificationValue({ ssoProviderId: 'org-1' }));
    await expect(
      rejectUnavailableSharedSsoCallback(prismaClient, { state: 'state-token' }, findVerificationValue),
    ).resolves.toBe('org-1');
  });

  it('allows the callback without querying a provider when there is no state parameter', async () => {
    const findUnique = vi.fn();
    const prismaClient = buildPrisma({ findUnique });
    const findVerificationValue = vi.fn();
    await expect(rejectUnavailableSharedSsoCallback(prismaClient, {}, findVerificationValue)).resolves.toBeNull();
    await expect(
      rejectUnavailableSharedSsoCallback(prismaClient, undefined, findVerificationValue),
    ).resolves.toBeNull();
    expect(findVerificationValue).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('allows the callback when the state token has no matching verification record', async () => {
    const findUnique = vi.fn();
    const prismaClient = buildPrisma({ findUnique });
    const findVerificationValue = vi.fn().mockResolvedValue(null);
    await expect(
      rejectUnavailableSharedSsoCallback(prismaClient, { state: 'expired-or-unknown' }, findVerificationValue),
    ).resolves.toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('allows the callback when the stored state carries no ssoProviderId (redirectURI was unset at sign-in)', async () => {
    const findUnique = vi.fn();
    const prismaClient = buildPrisma({ findUnique });
    const findVerificationValue = vi.fn().mockResolvedValue(verificationValue({ callbackURL: '/' }));
    await expect(
      rejectUnavailableSharedSsoCallback(prismaClient, { state: 'state-token' }, findVerificationValue),
    ).resolves.toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('allows the callback when the stored verification value is not valid JSON', async () => {
    const findUnique = vi.fn();
    const prismaClient = buildPrisma({ findUnique });
    const findVerificationValue = vi.fn().mockResolvedValue({ value: 'not-json' });
    await expect(
      rejectUnavailableSharedSsoCallback(prismaClient, { state: 'state-token' }, findVerificationValue),
    ).resolves.toBeNull();
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe('rejectUnavailableSsoCallback', () => {
  it('rejects a callback for a disabled provider', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ enabled: false }));
    const prismaClient = buildPrisma({ findUnique });
    await expect(rejectUnavailableSsoCallback(prismaClient, { providerId: 'org-1' })).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
    expect(findUnique).toHaveBeenCalledWith({ where: { providerId: 'org-1' } });
  });

  it('rejects a callback for a provider whose domain is not verified', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ domainVerifiedAt: null }));
    const prismaClient = buildPrisma({ findUnique });
    await expect(rejectUnavailableSsoCallback(prismaClient, { providerId: 'org-1' })).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
  });

  it('allows a callback for an enabled verified provider', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture());
    const prismaClient = buildPrisma({ findUnique });
    await expect(rejectUnavailableSsoCallback(prismaClient, { providerId: 'org-1' })).resolves.toBeUndefined();
  });

  it('allows a callback without querying when params are malformed', async () => {
    const findUnique = vi.fn();
    const prismaClient = buildPrisma({ findUnique });
    await expect(rejectUnavailableSsoCallback(prismaClient, undefined)).resolves.toBeUndefined();
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe('createAuthClient sso gate wiring', () => {
  it('registers a before hook', () => {
    const prismaClient = buildPrisma({});
    const auth = createAuthClient({ prismaClient });
    expect(auth.options.hooks?.before).toBeDefined();
  });

  it('rejects a disabled provider in the sign-in before hook body', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ enabled: false }));
    const prismaClient = buildPrisma({ findUnique });
    await expect(
      runBeforeHook(
        { prismaClient, verificationOptional: false },
        {
          path: '/sign-in/sso',
          body: { providerId: 'org-1' },
          context: idleContext(),
        },
      ),
    ).rejects.toMatchObject({ status: 'FORBIDDEN' });
    expect(findUnique).toHaveBeenCalledWith({ where: { providerId: 'org-1' } });
  });

  it('rejects a disabled provider in the callback before hook body', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ enabled: false }));
    const prismaClient = buildPrisma({ findUnique });
    await expect(
      runBeforeHook(
        { prismaClient, verificationOptional: false },
        {
          path: '/sso/callback/:providerId',
          params: { providerId: 'org-1' },
          context: idleContext(),
        },
      ),
    ).rejects.toMatchObject({ status: 'FORBIDDEN' });
    expect(findUnique).toHaveBeenCalledWith({ where: { providerId: 'org-1' } });
  });

  it('rejects an organization-slug sign-in in the before hook body without querying providers', async () => {
    const findUnique = vi.fn();
    const findMany = vi.fn();
    const prismaClient = buildPrisma({ findUnique, findMany });
    await expect(
      runBeforeHook(
        { prismaClient, verificationOptional: false },
        {
          path: '/sign-in/sso',
          body: { organizationSlug: 'acme' },
          context: idleContext(),
        },
      ),
    ).rejects.toMatchObject({ status: 'FORBIDDEN' });
    expect(findUnique).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('rejects the shared sso callback in the before hook body when the state-resolved provider is disabled', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ enabled: false }));
    const prismaClient = buildPrisma({ findUnique });
    const findVerificationValue = vi.fn().mockResolvedValue(verificationValue({ ssoProviderId: 'org-1' }));
    await expect(
      runBeforeHook(
        { prismaClient, verificationOptional: false },
        {
          path: '/sso/callback',
          query: { state: 'state-token' },
          context: { internalAdapter: { findVerificationValue } },
        },
      ),
    ).rejects.toMatchObject({ status: 'FORBIDDEN' });
    expect(findVerificationValue).toHaveBeenCalledWith('state-token');
  });

  it('allows the shared sso callback in the before hook body with no state parameter to resolve', async () => {
    const findUnique = vi.fn();
    const prismaClient = buildPrisma({ findUnique });
    const findVerificationValue = vi.fn();
    await expect(
      runBeforeHook(
        { prismaClient, verificationOptional: false },
        {
          path: '/sso/callback',
          query: {},
          context: { internalAdapter: { findVerificationValue } },
        },
      ),
    ).resolves.toBeUndefined();
    expect(findVerificationValue).not.toHaveBeenCalled();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('ignores unrelated paths without querying providers', async () => {
    const findUnique = vi.fn();
    const findMany = vi.fn();
    const prismaClient = buildPrisma({ findUnique, findMany });
    await expect(
      runBeforeHook(
        { prismaClient, verificationOptional: false },
        { path: '/sign-in/email', body: {}, context: idleContext() },
      ),
    ).resolves.toBeUndefined();
    expect(findUnique).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('rejects /sign-in/sso through the http handler when the resolved provider is disabled', async () => {
    const findMany = vi.fn().mockResolvedValue([providerFixture({ enabled: false })]);
    const auth = createAuthClient({ prismaClient: buildPrisma({ findMany }), relaxRateLimit: true });
    const response = await auth.handler(
      new Request('http://localhost:3000/api/v1/auth/sign-in/sso', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ email: 'user@example.com', callbackURL: '/' }),
      }),
    );
    expect(response.status).toBe(403);
    expect(findMany).toHaveBeenCalled();
  });

  it('answers 404 through the http handler for a subdomain email of an exact provider and stores no sign-in state', async () => {
    const signIn = async (provider: ReturnType<typeof providerRow>) => {
      const tables: Tables = { user: [], account: [], session: [], verification: [], ssoProvider: [provider] };
      const auth = createAuthClient({
        prismaClient: buildDatabase(tables),
        ssoSecretPepper: PEPPER,
        relaxRateLimit: true,
      });
      const response = await auth.handler(
        new Request('http://localhost:3000/api/v1/auth/sign-in/sso', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
          body: JSON.stringify({ email: 'user@eu.acme.test', callbackURL: 'http://localhost:3000/' }),
        }),
      );
      return { response, tables };
    };

    const exact = await signIn(providerRow({ exactDomain: true }));
    expect(exact.response.status).toBe(404);
    expect(exact.tables['verification']).toHaveLength(0);

    const suffix = await signIn(providerRow());
    expect(suffix.response.status).toBe(200);
    expect(suffix.tables['verification']).toHaveLength(1);
  });

  it('rejects the sso callback through the http handler when the provider is disabled', async () => {
    const findUnique = vi.fn().mockResolvedValue(providerFixture({ enabled: false }));
    const auth = createAuthClient({ prismaClient: buildPrisma({ findUnique }), relaxRateLimit: true });
    const response = await auth.handler(new Request('http://localhost:3000/api/v1/auth/sso/callback/org-1'));
    expect(response.status).toBe(403);
    expect(findUnique).toHaveBeenCalledWith({ where: { providerId: 'org-1' } });
  });

  it('rejects /sign-in/sso through the http handler when the body carries organizationSlug', async () => {
    const findUnique = vi.fn();
    const findMany = vi.fn();
    const auth = createAuthClient({ prismaClient: buildPrisma({ findUnique, findMany }), relaxRateLimit: true });
    const response = await auth.handler(
      new Request('http://localhost:3000/api/v1/auth/sign-in/sso', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({ organizationSlug: 'acme', callbackURL: '/' }),
      }),
    );
    expect(response.status).toBe(403);
    expect(findUnique).not.toHaveBeenCalled();
    expect(findMany).not.toHaveBeenCalled();
  });

  it('allows the shared sso callback through to the real handler when there is no state to resolve', async () => {
    const tables: Tables = { user: [], account: [], session: [], verification: [], ssoProvider: [] };
    const auth = createAuthClient({ prismaClient: buildDatabase(tables), relaxRateLimit: true });
    const response = await auth.handler(
      new Request('http://localhost:3000/api/v1/auth/sso/callback?code=abc&state=unknown-state'),
    );
    // No verification record for "unknown-state": the gate finds nothing to check and lets the
    // request reach better-auth's own handler, which then redirects on its own invalid-state error.
    expect(response.status).toBe(302);
  });

  it('rejects the shared sso callback through the http handler when the state-resolved provider is disabled', async () => {
    const tables: Tables = {
      user: [],
      account: [],
      session: [],
      verification: [
        {
          id: 'verification-1',
          identifier: 'shared-state-token',
          value: JSON.stringify({
            ssoProviderId: 'org-1',
            callbackURL: 'http://localhost:3000/',
            codeVerifier: 'verifier',
            expiresAt: Date.now() + 600_000,
          }),
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 600_000),
        },
      ],
      ssoProvider: [providerRow({ providerId: 'org-1', organizationId: 'org-1', enabled: false })],
    };
    const auth = createAuthClient({ prismaClient: buildDatabase(tables), relaxRateLimit: true });
    const response = await auth.handler(
      new Request('http://localhost:3000/api/v1/auth/sso/callback?code=abc&state=shared-state-token'),
    );
    expect(response.status).toBe(403);
  });
});

describe('a provider whose claim the host refuses', () => {
  const REFUSED = { status: 'FORBIDDEN', body: { message: 'SSO sign-in is not available for this provider' } };
  const claim = { providerId: 'org-1', organizationId: 'org-1', domain: 'example.com', issuer: 'https://idp.example.com' };

  it('refuses a sign-in routed by providerId and names the claim to the host', async () => {
    const isClaimRefused = vi.fn().mockResolvedValue(true);
    const prismaClient = buildPrisma({ findUnique: vi.fn().mockResolvedValue(providerFixture()) });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { providerId: 'org-1' }, isClaimRefused)).rejects.toMatchObject(
      REFUSED,
    );
    expect(isClaimRefused).toHaveBeenCalledWith(claim);
  });

  it('refuses a sign-in routed by email domain', async () => {
    const prismaClient = buildPrisma({ findMany: vi.fn().mockResolvedValue([providerFixture()]) });
    await expect(
      rejectUnavailableSsoSignIn(prismaClient, { email: 'user@example.com' }, vi.fn().mockResolvedValue(true)),
    ).rejects.toMatchObject(REFUSED);
  });

  it('lets a sign-in through when the host holds no objection', async () => {
    const prismaClient = buildPrisma({ findUnique: vi.fn().mockResolvedValue(providerFixture()) });
    await expect(
      rejectUnavailableSsoSignIn(prismaClient, { providerId: 'org-1' }, vi.fn().mockResolvedValue(false)),
    ).resolves.toBeNull();
  });

  it('refuses the callback of the provider route', async () => {
    const prismaClient = buildPrisma({ findUnique: vi.fn().mockResolvedValue(providerFixture()) });
    await expect(
      rejectUnavailableSsoCallback(prismaClient, { providerId: 'org-1' }, vi.fn().mockResolvedValue(true)),
    ).rejects.toMatchObject(REFUSED);
  });

  it('refuses the shared callback for the provider of the state', async () => {
    const prismaClient = buildPrisma({ findUnique: vi.fn().mockResolvedValue(providerFixture()) });
    const findVerificationValue = vi.fn().mockResolvedValue(verificationValue({ ssoProviderId: 'org-1' }));
    await expect(
      rejectUnavailableSharedSsoCallback(
        prismaClient,
        { state: 'state-token' },
        findVerificationValue,
        vi.fn().mockResolvedValue(true),
      ),
    ).rejects.toMatchObject(REFUSED);
  });

  it('never asks the host about a provider with no organization', async () => {
    const isClaimRefused = vi.fn().mockResolvedValue(true);
    const prismaClient = buildPrisma({
      findUnique: vi.fn().mockResolvedValue(providerFixture({ organizationId: null })),
    });
    await expect(rejectUnavailableSsoSignIn(prismaClient, { providerId: 'org-1' }, isClaimRefused)).resolves.toBeNull();
    expect(isClaimRefused).not.toHaveBeenCalled();
  });

  it('refuses the sign-in route through the before hook of the auth client', async () => {
    const prismaClient = buildPrisma({ findUnique: vi.fn().mockResolvedValue(providerFixture()) });
    await expect(
      runBeforeHook(
        { prismaClient, verificationOptional: false, isSsoClaimRefused: vi.fn().mockResolvedValue(true) },
        { path: '/sign-in/sso', body: { providerId: 'org-1' }, context: idleContext() },
      ),
    ).rejects.toMatchObject(REFUSED);
  });

  it('refuses the provider callback route through the before hook of the auth client', async () => {
    const prismaClient = buildPrisma({ findUnique: vi.fn().mockResolvedValue(providerFixture()) });
    await expect(
      runBeforeHook(
        { prismaClient, verificationOptional: false, isSsoClaimRefused: vi.fn().mockResolvedValue(true) },
        { path: '/sso/callback/:providerId', params: { providerId: 'org-1' }, context: idleContext() },
      ),
    ).rejects.toMatchObject(REFUSED);
  });

  it('refuses the shared callback route through the before hook of the auth client', async () => {
    const prismaClient = buildPrisma({ findUnique: vi.fn().mockResolvedValue(providerFixture()) });
    const findVerificationValue = vi.fn().mockResolvedValue(verificationValue({ ssoProviderId: 'org-1' }));
    await expect(
      runBeforeHook(
        { prismaClient, verificationOptional: false, isSsoClaimRefused: vi.fn().mockResolvedValue(true) },
        {
          path: '/sso/callback',
          query: { state: 'state-token' },
          context: { internalAdapter: { findVerificationValue } },
        },
      ),
    ).rejects.toMatchObject(REFUSED);
  });
});
