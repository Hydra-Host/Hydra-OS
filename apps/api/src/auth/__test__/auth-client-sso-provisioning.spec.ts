import { Logger } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { isRecord } from '@repo/utils';
import type { SsoClaimRules } from 'src/organizations/sso/sso-claim-rules';
import { PrismaClient } from 'src/prisma/prisma.client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAuthClient } from '../auth-client.module';
import { createSsoEgressGuard } from '../sso-egress/sso-egress-guard';

const unguardedFetch = vi.fn<typeof fetch>();
vi.stubGlobal('fetch', unguardedFetch);

type RefusalFor = SsoClaimRules['refusalFor'];

const buildClient = (refusalFor?: RefusalFor, requestId: string | null = null) => {
  const provision = vi.fn(async () => {});
  const prismaClient = new PrismaClient({
    adapter: new PrismaPg({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' }),
  });
  Object.defineProperty(prismaClient, 'ssoProvider', {
    value: {
      findUnique: vi.fn(async () => ({
        providerId: 'sso-org-1',
        organizationId: 'org-1',
        domain: 'example.com',
        issuer: 'https://idp.example.com',
        exactDomain: false,
        enabled: true,
        domainVerifiedAt: new Date(),
      })),
    },
  });
  Object.defineProperty(prismaClient, 'user', {
    value: { findUnique: vi.fn(async () => ({ id: 'user-1', email: 'member@example.com', createdAt: new Date(0) })) },
  });
  Object.defineProperty(prismaClient, 'account', { value: { count: vi.fn(async () => 1) } });
  Object.defineProperty(prismaClient, 'member', {
    value: { findUnique: vi.fn(async () => ({ id: 'member-1', deletedAt: null })) },
  });
  const eventLogService = { recordBestEffort: vi.fn(async () => {}) };
  const contextService = { requestFields: vi.fn(() => ({})), requestId };
  const authClient = buildAuthClient(
    prismaClient,
    { canDeliver: () => true },
    { enqueue: vi.fn(async () => {}) },
    null,
    { provision },
    eventLogService as never,
    contextService as never,
    { findStrictByBreakGlassUser: vi.fn(async () => []), findOrganizationIdOfProvider: vi.fn(async () => null) },
    null,
    null,
    refusalFor ? { refusalFor } : null,
  );
  return { authClient, provision };
};

const hasProvisionUser = (value: unknown): value is { options: { provisionUser: (data: unknown) => Promise<void> } } =>
  isRecord(value) && isRecord(value.options) && typeof value.options.provisionUser === 'function';

const findSsoProvisionUser = (authClient: ReturnType<typeof buildClient>['authClient']) => {
  const ssoPlugin = (authClient.options.plugins ?? []).find((plugin) => plugin.id === 'sso');
  return hasProvisionUser(ssoPlugin) ? ssoPlugin.options.provisionUser : undefined;
};

describe('buildAuthClient sso provisioning wiring', () => {
  beforeEach(() => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('routes the sso plugin provisionUser callback to SsoProvisioningService.provision', async () => {
    const { authClient, provision } = buildClient();
    const provisionUser = findSsoProvisionUser(authClient);
    expect(provisionUser).toBeTypeOf('function');
    await provisionUser?.({
      user: { id: 'user-1', email: 'new.user@example.com' },
      provider: { providerId: 'sso-org-1', organizationId: 'org-1', domain: 'example.com' },
      userInfo: { roles: ['Admin'] },
    });
    expect(provision).toHaveBeenCalledTimes(1);
    expect(provision).toHaveBeenCalledWith({
      userId: 'user-1',
      email: 'new.user@example.com',
      providerId: 'sso-org-1',
      organizationId: 'org-1',
      domain: 'example.com',
      claims: { roles: ['Admin'] },
    });
  });

  const provisionData = {
    user: { id: 'user-1', email: 'new.user@example.com' },
    provider: { providerId: 'sso-org-1', organizationId: 'org-1', domain: 'example.com' },
    userInfo: {},
  };

  it('runs provisioning outside the SSO fetch scope, so its request goes to the plain fetch', async () => {
    const { authClient, provision } = buildClient();
    const checked = vi.fn().mockResolvedValue(new Response('{}'));
    const guard = createSsoEgressGuard({
      policy: {
        allowAll: false,
        allowHttp: false,
        trustedOrigins: new Set(),
        allowedPorts: new Set([443]),
        isDeniedAddress: () => true,
      },
      logger: { warn: vi.fn(), error: vi.fn() },
      fetch: checked,
    });
    unguardedFetch.mockReset().mockResolvedValue(new Response('{}'));
    provision.mockImplementation(async () => {
      await fetch('https://plugin.internal.example/members');
    });
    const provisionUser = findSsoProvisionUser(authClient);

    await guard.run('sign-in', async () => {
      await provisionUser?.(provisionData);
      await fetch('https://idp.example.com/userinfo');
    });

    expect(unguardedFetch.mock.calls.map(([url]) => url)).toEqual(['https://plugin.internal.example/members']);
    expect(checked.mock.calls.map(([, url]) => url)).toEqual(['https://idp.example.com/userinfo']);
  });

  it('runs provisioning with no open scope, as a callback of a route that is no SSO route does', async () => {
    const { authClient, provision } = buildClient();
    unguardedFetch.mockReset().mockResolvedValue(new Response('{}'));
    provision.mockImplementation(async () => {
      await fetch('https://plugin.internal.example/members');
    });

    await findSsoProvisionUser(authClient)?.(provisionData);

    expect(unguardedFetch).toHaveBeenCalledTimes(1);
  });

  it('does not provision when the provider has no organization', async () => {
    const { authClient, provision } = buildClient();
    const provisionUser = findSsoProvisionUser(authClient);
    await provisionUser?.({
      user: { id: 'user-1', email: 'new.user@example.com' },
      provider: { providerId: 'shared-provider', organizationId: null, domain: 'example.com' },
      userInfo: {},
    });
    expect(provision).not.toHaveBeenCalled();
  });
});

describe('buildAuthClient sso claim rules wiring', () => {
  const ssoAccount = {
    id: 'account-1',
    userId: 'user-1',
    providerId: 'sso-org-1',
    accountId: 'idp-user-1',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  beforeEach(() => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-better-auth-secret-at-least-32-chars-long');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('refuses the sso account of a member when the claim of the provider is reserved', async () => {
    const refusalFor = vi.fn<RefusalFor>(async () => 'reserved-domain');
    const { authClient } = buildClient(refusalFor);

    await expect(authClient.options.databaseHooks?.account?.create?.before?.(ssoAccount, null)).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
    expect(refusalFor).toHaveBeenCalledWith({
      providerId: 'sso-org-1',
      organizationId: 'org-1',
      domain: 'example.com',
      issuer: 'https://idp.example.com',
    });
  });

  it.each<{ requestId: string | null; expected: string }>([
    { requestId: 'req-123', expected: 'req-123' },
    { requestId: null, expected: 'none' },
  ])('logs a warning that ends with the request id $expected when the claim is reserved', async ({ requestId, expected }) => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { authClient } = buildClient(
      vi.fn<RefusalFor>(async () => 'reserved-domain'),
      requestId,
    );

    await expect(authClient.options.databaseHooks?.account?.create?.before?.(ssoAccount, null)).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
    expect(warn).toHaveBeenCalledWith(
      `SSO sign-in refused: provider=sso-org-1 org=org-1 holds a claim that is reserved (reserved-domain) requestId=${expected}`,
    );
  });

  it('keeps the sso account of a member when the claim rules hold no objection', async () => {
    const { authClient } = buildClient(vi.fn<RefusalFor>(async () => null));

    await expect(
      authClient.options.databaseHooks?.account?.create?.before?.(ssoAccount, null),
    ).resolves.toMatchObject({ data: { providerId: 'sso-org-1' } });
  });
});
