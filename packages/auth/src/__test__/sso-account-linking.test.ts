import { createPrismaClient } from '@repo/database';
import { assertSsoAccountCreationAllowed } from '@repo/sso';
import { betterAuth, type BetterAuthOptions } from 'better-auth';
import { handleOAuthUserInfo } from 'better-auth/oauth2';
import { describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';

const buildAuth = () => {
  const prismaClient = createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });
  return createAuthClient({ prismaClient });
};

const buildContext = () => {
  const options: BetterAuthOptions = buildAuth().options;
  return betterAuth(options).$context;
};

type AuthContext = Awaited<ReturnType<typeof buildContext>>;

const unexpectedResponse = (): never => {
  throw new Error('the link flow must not redirect or raise through the endpoint context');
};

const endpointContext = (context: AuthContext): Parameters<typeof handleOAuthUserInfo>[0] => ({
  method: 'GET',
  path: '/sso/callback',
  body: undefined,
  query: undefined,
  params: {},
  request: undefined,
  headers: undefined,
  setHeader: () => {},
  setStatus: () => {},
  getHeader: () => null,
  getCookie: () => null,
  getSignedCookie: async () => null,
  setCookie: () => '',
  setSignedCookie: async () => '',
  responseHeaders: new Headers(),
  json: async (json) => json,
  redirect: unexpectedResponse,
  error: unexpectedResponse,
  context,
});

const userFixture = {
  id: 'user-1',
  email: 'member@acme.test',
  emailVerified: false,
  name: 'Member One',
  createdAt: new Date(),
  updatedAt: new Date(),
};

const sessionFixture = {
  id: 'session-1',
  userId: userFixture.id,
  token: 'token-1',
  expiresAt: new Date(Date.now() + 60_000),
  createdAt: new Date(),
  updatedAt: new Date(),
};

const linkInput = (emailVerified: boolean): Parameters<typeof handleOAuthUserInfo>[1] => ({
  userInfo: { id: 'idp-user-1', email: userFixture.email, name: userFixture.name, emailVerified },
  account: { providerId: 'acme-oidc', accountId: 'idp-user-1', accessToken: '', refreshToken: '' },
  callbackURL: 'http://localhost:3000/',
  disableSignUp: false,
  isTrustedProvider: false,
  trustProviderByName: false,
});

const stubAdapter = async (localEmailVerified = false) => {
  const context = await buildContext();
  const localUser = { ...userFixture, emailVerified: localEmailVerified };
  const linkAccount = vi.fn().mockResolvedValue({ id: 'account-1' });
  const updateUser = vi.fn().mockResolvedValue({ ...localUser, emailVerified: true });
  Object.assign(context.internalAdapter, {
    findAccountOwnerByKey: vi.fn().mockResolvedValue(null),
    findUserByEmail: vi.fn().mockResolvedValue({ user: localUser, accounts: [] }),
    linkAccount,
    updateUser,
    createSession: vi.fn().mockResolvedValue(sessionFixture),
  });
  return { context, linkAccount, updateUser };
};

const blockedLinkGatePrisma = (options: { invitation?: Record<string, unknown>; verified?: boolean } = {}) => {
  const prismaClient = createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });
  Object.defineProperty(prismaClient, 'ssoProvider', {
    value: {
      findUnique: vi.fn().mockResolvedValue({
        providerId: 'acme-oidc',
        organizationId: 'org-1',
        domain: 'acme.test',
        enabled: options.verified === true,
        domainVerifiedAt: options.verified === true ? new Date() : null,
        exactDomain: false,
      }),
    },
  });
  Object.defineProperty(prismaClient, 'user', {
    value: { findUnique: vi.fn().mockResolvedValue(userFixture) },
  });
  Object.defineProperty(prismaClient, 'account', {
    value: { count: vi.fn().mockResolvedValue(1) },
  });
  Object.defineProperty(prismaClient, 'member', {
    value: { findUnique: vi.fn().mockResolvedValue(null) },
  });
  Object.defineProperty(prismaClient, 'invitation', {
    value: { findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(options.invitation ?? null) },
  });
  return prismaClient;
};

describe('sso account linking', () => {
  it('keeps the local-email-verified requirement for account linking (pre-registration takeover defense)', () => {
    const account: BetterAuthOptions['account'] = buildAuth().options.account;
    expect(account?.accountLinking?.requireLocalEmailVerified).not.toBe(false);
  });

  it('refuses to link an idp-verified sso identity onto an unverified local password account', async () => {
    const { context, linkAccount } = await stubAdapter(false);
    const result = await handleOAuthUserInfo(endpointContext(context), linkInput(true));
    expect(result).toMatchObject({ error: 'account not linked', data: null });
    expect(linkAccount).not.toHaveBeenCalled();
  });

  it('links an idp-verified account to an existing password user whose local email is verified', async () => {
    const { context, linkAccount } = await stubAdapter(true);
    const result = await handleOAuthUserInfo(endpointContext(context), linkInput(true));
    expect(result.error).toBeNull();
    expect(linkAccount).toHaveBeenCalledWith(
      expect.objectContaining({ providerId: 'acme-oidc', accountId: 'idp-user-1', userId: userFixture.id }),
    );
  });

  it('still refuses to link when the idp does not assert email_verified', async () => {
    const { context, linkAccount } = await stubAdapter(true);
    const result = await handleOAuthUserInfo(endpointContext(context), linkInput(false));
    expect(result).toMatchObject({ error: 'account not linked', data: null });
    expect(linkAccount).not.toHaveBeenCalled();
  });

  it('raises a non-member auto-link rejection from the account gate with a code the callback can redirect with', async () => {
    const { context } = await stubAdapter(true);
    const gatePrisma = blockedLinkGatePrisma();
    const gatedLinkAccount = vi.fn().mockImplementation(async (account: { userId: string; providerId: string }) => {
      await assertSsoAccountCreationAllowed(gatePrisma, account);
      return { id: 'account-1' };
    });
    Object.assign(context.internalAdapter, { linkAccount: gatedLinkAccount });
    await expect(handleOAuthUserInfo(endpointContext(context), linkInput(true))).rejects.toMatchObject({
      body: { code: 'SSO_LINK_REFUSED' },
    });
    expect(gatedLinkAccount).toHaveBeenCalled();
  });

  it('refuses to auto-link an existing user who holds only a pending invitation to the organization', async () => {
    const { context } = await stubAdapter(true);
    const gatePrisma = blockedLinkGatePrisma({ invitation: { id: 'invite-1' }, verified: true });
    const gatedLinkAccount = vi.fn().mockImplementation(async (account: { userId: string; providerId: string }) => {
      await assertSsoAccountCreationAllowed(gatePrisma, account);
      return { id: 'account-1' };
    });
    Object.assign(context.internalAdapter, { linkAccount: gatedLinkAccount });
    await expect(handleOAuthUserInfo(endpointContext(context), linkInput(true))).rejects.toMatchObject({
      body: { code: 'SSO_LINK_REFUSED' },
    });
    expect(gatedLinkAccount).toHaveBeenCalled();
  });
});
