import { Test } from '@nestjs/testing';
import { Prisma, type SsoProvider } from '@repo/database';
import { decryptSsoClientSecret, encryptSsoClientSecret } from '@repo/sso';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { OrganizationSsoRepository } from '../../../organizations/sso/organization-sso.repository';
import { PrismaClient } from '../../../prisma/prisma.client';
import { seedSsoProviders } from '../seed-sso-provider';

const SSO_ORG_ID = '00000000-0000-0000-0000-000000000003';
const SSO_REQUIRED_ORG_ID = '00000000-0000-0000-0000-000000000004';
const PEPPER = 'test-better-auth-secret-at-least-32-chars-long';
const DEX_ISSUER = 'http://127.0.0.1:5556/dex';

type StoredProvider = Partial<SsoProvider> & { providerId: string };

const SecretSchema = z.object({ clientSecret: z.string() });
const storedSecret = (oidcConfig: string | null | undefined) =>
  decryptSsoClientSecret(PEPPER, SecretSchema.parse(JSON.parse(oidcConfig ?? '{}')).clientSecret);

async function makeApp(options?: {
  inviteeExists?: boolean;
  pendingInvitation?: { id: string; expiresAt: Date };
  providers?: StoredProvider[];
}) {
  const users = new Map([['sso-owner@hydraos.local', { id: 'user-sso-owner' }]]);
  if (options?.inviteeExists) {
    users.set('sso-invitee@sso.hydraos.local', { id: 'user-invitee' });
  }
  const providers = new Map((options?.providers ?? []).map((provider) => [provider.providerId, provider]));
  const merge = (providerId: string, data: Partial<SsoProvider>) => {
    const next = { ...providers.get(providerId), ...data, providerId };
    providers.set(providerId, next);
    return next;
  };
  const unchangedSince = (provider: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) => provider[key] === value);
  const prisma = {
    ssoProvider: {
      findUnique: vi.fn(({ where }: { where: { providerId: string } }) =>
        Promise.resolve(providers.get(where.providerId) ?? null),
      ),
      create: vi.fn(({ data }: { data: StoredProvider }) =>
        Promise.resolve(merge(data.providerId, { id: `row-${data.providerId}`, domainVerifiedAt: null, ...data })),
      ),
      update: vi.fn(({ where, data }: { where: { providerId: string }; data: Partial<SsoProvider> }) =>
        Promise.resolve(merge(where.providerId, data)),
      ),
      updateManyAndReturn: vi.fn(({ where, data }: { where: Record<string, unknown>; data: Partial<SsoProvider> }) =>
        Promise.resolve(
          [...providers.values()]
            .filter((provider) => unchangedSince(provider, where))
            .map((provider) => merge(provider.providerId, data)),
        ),
      ),
      updateMany: vi.fn(
        ({ where, data }: { where: { providerId: string | { not: string } }; data: Partial<SsoProvider> }) => {
          if (typeof where.providerId !== 'string') return Promise.resolve({ count: 0 });
          merge(where.providerId, data);
          return Promise.resolve({ count: 1 });
        },
      ),
    },
    account: { deleteMany: vi.fn().mockResolvedValue({ count: 0 }) },
    $transaction: vi.fn((work: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>)) =>
      Array.isArray(work) ? Promise.all(work) : work(prisma),
    ),
    organizationMemberRole: { findMany: vi.fn().mockResolvedValue([{ id: 'role-member' }]) },
    user: {
      findUnique: vi.fn(({ where }: { where: { email: string } }) => Promise.resolve(users.get(where.email) ?? null)),
    },
    invitation: {
      findFirst: vi.fn().mockResolvedValue(options?.pendingInvitation ?? null),
      create: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
  };
  const app = await Test.createTestingModule({
    providers: [OrganizationSsoRepository, { provide: PrismaClient, useValue: prisma }],
  }).compile();
  return { app, prisma, providers };
}

function expectedOidcConfig(issuer: string, clientId: string) {
  return {
    issuer,
    clientId,
    clientSecret: expect.stringMatching(/^enc:v1:/),
    authorizationEndpoint: `${issuer}/auth`,
    tokenEndpoint: `${issuer}/token`,
    tokenEndpointAuthentication: 'client_secret_basic',
    jwksEndpoint: `${issuer}/keys`,
    discoveryEndpoint: `${issuer}/.well-known/openid-configuration`,
    userInfoEndpoint: `${issuer}/userinfo`,
    overrideUserInfo: false,
    scopes: ['openid', 'email', 'profile'],
  };
}

const legacyProvider = (
  organizationId: string,
  domain: string,
  issuer = DEX_ISSUER,
  clientSecret = 'brokkr-local-secret',
): StoredProvider => ({
  id: `row-org-${organizationId}`,
  providerId: `org-${organizationId}`,
  organizationId,
  issuer,
  domain,
  oidcConfig: JSON.stringify({
    ...expectedOidcConfig(issuer, 'brokkr-local'),
    clientSecret,
  }),
  enabled: true,
  required: false,
  rolesClaimName: null,
  domainVerificationToken: 'a'.repeat(64),
  domainVerifiedAt: new Date('2025-12-01T00:00:00.000Z'),
});

const legacyProviders = (issuer?: string) => [
  legacyProvider(SSO_ORG_ID, 'sso.hydraos.local', issuer),
  legacyProvider(SSO_REQUIRED_ORG_ID, 'sso-required.hydraos.local', issuer),
];

const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' });

describe('seedSsoProviders', () => {
  beforeEach(() => {
    vi.stubEnv('NODE_ENV', 'development');
    vi.stubEnv('HH_ENV', 'dev');
    vi.stubEnv('AUTH_BYPASS_ENABLED', 'true');
    vi.stubEnv('BETTER_AUTH_SECRET', PEPPER);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('does nothing when the local auth-bypass policy is disabled', async () => {
    vi.stubEnv('AUTH_BYPASS_ENABLED', '');
    const { app, prisma } = await makeApp();
    const get = vi.spyOn(app, 'get');

    await seedSsoProviders(app);

    expect(get).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
  });

  it('creates both dex providers through the writer with an encrypted secret', async () => {
    const { app, prisma } = await makeApp();
    await seedSsoProviders(app);

    expect(prisma.ssoProvider.create).toHaveBeenCalledTimes(2);
    const [first, second] = prisma.ssoProvider.create.mock.calls.map(([call]) => call.data);

    expect(first).toMatchObject({
      providerId: `org-${SSO_ORG_ID}`,
      issuer: DEX_ISSUER,
      domain: 'sso.hydraos.local',
      organizationId: SSO_ORG_ID,
      domainVerificationToken: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(JSON.parse(first.oidcConfig ?? '')).toEqual(expectedOidcConfig(DEX_ISSUER, 'brokkr-local'));
    expect(storedSecret(first.oidcConfig)).toBe('brokkr-local-secret');
    expect(second).toMatchObject({
      providerId: `org-${SSO_REQUIRED_ORG_ID}`,
      domain: 'sso-required.hydraos.local',
      organizationId: SSO_REQUIRED_ORG_ID,
    });

    expect(prisma.ssoProvider.update).toHaveBeenCalledWith({
      where: { providerId: `org-${SSO_ORG_ID}` },
      data: { enabled: true, required: false },
    });
    expect(prisma.ssoProvider.update).toHaveBeenCalledWith({
      where: { providerId: `org-${SSO_REQUIRED_ORG_ID}` },
      data: { enabled: true, required: true },
    });
  });

  it('leaves both providers verified, enabled and required as the spec says', async () => {
    const { app, providers } = await makeApp();
    await seedSsoProviders(app);

    expect(providers.get(`org-${SSO_ORG_ID}`)).toMatchObject({
      enabled: true,
      required: false,
      domainVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(providers.get(`org-${SSO_REQUIRED_ORG_ID}`)).toMatchObject({
      enabled: true,
      required: true,
      domainVerifiedAt: new Date('2026-01-01T00:00:00.000Z'),
    });
  });

  it('goes on when another replica created a provider', async () => {
    const { app, prisma } = await makeApp();
    prisma.ssoProvider.create.mockRejectedValueOnce(uniqueViolation());

    await expect(seedSsoProviders(app)).resolves.toBeUndefined();

    expect(prisma.ssoProvider.create).toHaveBeenCalledTimes(2);
    expect(prisma.ssoProvider.update).toHaveBeenCalledTimes(1);
    expect(prisma.ssoProvider.update).toHaveBeenCalledWith({
      where: { providerId: `org-${SSO_REQUIRED_ORG_ID}` },
      data: { enabled: true, required: true },
    });
  });

  it('honors the LOCAL_SSO env overrides', async () => {
    vi.stubEnv('LOCAL_SSO_ISSUER', 'http://dex.internal:6006/dex');
    vi.stubEnv('LOCAL_SSO_CLIENT_ID', 'other-client');
    vi.stubEnv('LOCAL_SSO_CLIENT_SECRET', 'other-secret');
    const { app, prisma } = await makeApp();
    await seedSsoProviders(app);

    const [first] = prisma.ssoProvider.create.mock.calls.map(([call]) => call.data);
    expect(first.issuer).toBe('http://dex.internal:6006/dex');
    expect(JSON.parse(first.oidcConfig ?? '')).toEqual(
      expectedOidcConfig('http://dex.internal:6006/dex', 'other-client'),
    );
    expect(storedSecret(first.oidcConfig)).toBe('other-secret');
  });

  it('makes no network call', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { app } = await makeApp();

    await seedSsoProviders(app);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('unlinks no account and rewrites no provider on a second boot with the same config', async () => {
    const { app, prisma } = await makeApp();
    await seedSsoProviders(app);
    const verifiedAt = new Date('2026-01-01T00:00:00.000Z');
    vi.setSystemTime(new Date('2026-02-01T00:00:00.000Z'));
    prisma.ssoProvider.update.mockClear();
    prisma.ssoProvider.updateMany.mockClear();
    prisma.$transaction.mockClear();

    await seedSsoProviders(app);

    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.create).toHaveBeenCalledTimes(2);
    expect(prisma.ssoProvider.updateManyAndReturn).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.updateMany).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.update.mock.calls.map(([call]) => call)).toEqual([
      { where: { providerId: `org-${SSO_ORG_ID}` }, data: { enabled: true, required: false } },
      { where: { providerId: `org-${SSO_REQUIRED_ORG_ID}` }, data: { enabled: true, required: true } },
    ]);
    expect(prisma.ssoProvider.findUnique).toHaveBeenCalledTimes(4);
    const stored = await prisma.ssoProvider.findUnique({ where: { providerId: `org-${SSO_ORG_ID}` } });
    expect(stored?.domainVerifiedAt).toEqual(verifiedAt);
  });

  it('encrypts the plain secret of a provider from an older boot and unlinks no account', async () => {
    const { app, prisma, providers } = await makeApp({ providers: legacyProviders() });

    await seedSsoProviders(app);

    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.updateMany).not.toHaveBeenCalled();
    for (const organizationId of [SSO_ORG_ID, SSO_REQUIRED_ORG_ID]) {
      const stored = providers.get(`org-${organizationId}`);
      expect(JSON.parse(stored?.oidcConfig ?? '')).toMatchObject(expectedOidcConfig(DEX_ISSUER, 'brokkr-local'));
      expect(storedSecret(stored?.oidcConfig)).toBe('brokkr-local-secret');
      expect(stored).toMatchObject({
        issuer: DEX_ISSUER,
        enabled: true,
        required: organizationId === SSO_REQUIRED_ORG_ID,
        domainVerificationToken: 'a'.repeat(64),
        domainVerifiedAt: new Date('2025-12-01T00:00:00.000Z'),
      });
    }
  });

  it('boots and encrypts both secrets again when an earlier allocation encrypted them with its own pepper', async () => {
    const earlier = encryptSsoClientSecret('secret-of-an-earlier-allocation-at-least-32-chars', 'brokkr-local-secret');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { app, prisma, providers } = await makeApp({
      providers: [
        legacyProvider(SSO_ORG_ID, 'sso.hydraos.local', DEX_ISSUER, earlier),
        legacyProvider(SSO_REQUIRED_ORG_ID, 'sso-required.hydraos.local', DEX_ISSUER, earlier),
      ],
    });

    await expect(seedSsoProviders(app)).resolves.toBeUndefined();

    expect(prisma.ssoProvider.create).not.toHaveBeenCalled();
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.updateMany).not.toHaveBeenCalled();
    expect(prisma.ssoProvider.updateManyAndReturn).toHaveBeenCalledTimes(2);
    for (const [call] of prisma.ssoProvider.updateManyAndReturn.mock.calls) {
      expect(call.data).toMatchObject({ enabled: true, required: false });
      expect(call.data).not.toHaveProperty('domainVerifiedAt');
      expect(call.data).not.toHaveProperty('domainVerificationToken');
    }
    for (const organizationId of [SSO_ORG_ID, SSO_REQUIRED_ORG_ID]) {
      const stored = providers.get(`org-${organizationId}`);
      expect(storedSecret(stored?.oidcConfig)).toBe('brokkr-local-secret');
      expect(stored).toMatchObject({
        enabled: true,
        required: organizationId === SSO_REQUIRED_ORG_ID,
        domainVerificationToken: 'a'.repeat(64),
        domainVerifiedAt: new Date('2025-12-01T00:00:00.000Z'),
      });
    }
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('boots when another replica verifies both providers before the verification of this one', async () => {
    const secret = encryptSsoClientSecret(PEPPER, 'brokkr-local-secret');
    const created = (organizationId: string, domain: string) => ({
      ...legacyProvider(organizationId, domain, DEX_ISSUER, secret),
      enabled: false,
      domainVerifiedAt: null,
    });
    const { app, prisma, providers } = await makeApp({
      providers: [created(SSO_ORG_ID, 'sso.hydraos.local'), created(SSO_REQUIRED_ORG_ID, 'sso-required.hydraos.local')],
    });
    const verifiedElsewhere = new Date('2025-12-31T23:59:59.000Z');
    prisma.ssoProvider.updateMany.mockImplementation(({ where }) => {
      if (typeof where.providerId === 'string') {
        providers.set(where.providerId, {
          ...providers.get(where.providerId),
          providerId: where.providerId,
          enabled: true,
          domainVerifiedAt: verifiedElsewhere,
        });
      }
      return Promise.resolve({ count: 0 });
    });

    await expect(seedSsoProviders(app)).resolves.toBeUndefined();

    expect(prisma.ssoProvider.updateManyAndReturn).not.toHaveBeenCalled();
    expect(prisma.account.deleteMany).not.toHaveBeenCalled();
    for (const organizationId of [SSO_ORG_ID, SSO_REQUIRED_ORG_ID]) {
      expect(providers.get(`org-${organizationId}`)).toMatchObject({
        enabled: true,
        required: organizationId === SSO_REQUIRED_ORG_ID,
        domainVerifiedAt: verifiedElsewhere,
      });
    }
  });

  it('unlinks the accounts of both providers when the issuer changes', async () => {
    const { app, prisma, providers } = await makeApp({ providers: legacyProviders('http://old-dex.internal:5556/dex') });

    await seedSsoProviders(app);

    expect(prisma.account.deleteMany.mock.calls.map(([call]) => call)).toEqual([
      { where: { providerId: `org-${SSO_ORG_ID}` } },
      { where: { providerId: `org-${SSO_REQUIRED_ORG_ID}` } },
    ]);
    expect(providers.get(`org-${SSO_ORG_ID}`)).toMatchObject({ issuer: DEX_ISSUER, enabled: true, required: false });
  });

  it('creates the pending invitation for the sso invitee when absent', async () => {
    const { app, prisma } = await makeApp();
    await seedSsoProviders(app);

    expect(prisma.invitation.create).toHaveBeenCalledWith({
      data: {
        email: 'sso-invitee@sso.hydraos.local',
        organizationId: SSO_ORG_ID,
        assignedRoleId: 'role-member',
        status: 'pending',
        inviterId: 'user-sso-owner',
        expiresAt: new Date('2026-01-03T00:00:00.000Z'),
      },
    });
    expect(prisma.invitation.update).not.toHaveBeenCalled();
  });

  it('skips the invitation when the invitee user already exists', async () => {
    const { app, prisma } = await makeApp({ inviteeExists: true });
    await seedSsoProviders(app);

    expect(prisma.invitation.findFirst).not.toHaveBeenCalled();
    expect(prisma.invitation.create).not.toHaveBeenCalled();
    expect(prisma.invitation.update).not.toHaveBeenCalled();
  });

  it('refreshes an expired pending invitation', async () => {
    const { app, prisma } = await makeApp({
      pendingInvitation: { id: 'inv-1', expiresAt: new Date('2025-12-31T00:00:00.000Z') },
    });
    await seedSsoProviders(app);

    expect(prisma.invitation.create).not.toHaveBeenCalled();
    expect(prisma.invitation.update).toHaveBeenCalledWith({
      where: { id: 'inv-1' },
      data: { expiresAt: new Date('2026-01-03T00:00:00.000Z') },
    });
  });

  it('leaves an unexpired pending invitation untouched', async () => {
    const { app, prisma } = await makeApp({
      pendingInvitation: { id: 'inv-1', expiresAt: new Date('2026-01-02T00:00:00.000Z') },
    });
    await seedSsoProviders(app);

    expect(prisma.invitation.create).not.toHaveBeenCalled();
    expect(prisma.invitation.update).not.toHaveBeenCalled();
  });
});
