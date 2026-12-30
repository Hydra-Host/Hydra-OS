import type { SsoProvider } from '@repo/database';
import { createPrismaClient } from '@repo/database';
import { assertSsoAccountCreationAllowed, createSsoProvisionUserAdapter } from '@repo/sso';
import { APIError } from 'better-auth/api';
import { describe, expect, it, vi } from 'vitest';
import { runAccountCreateBeforeHook } from '../before-hooks';
import { createAuthClient } from '../index';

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

const userFixture = (email = 'user@example.com', createdAt = new Date()) => ({ id: 'user-1', email, createdAt });

const memberFixture = (deletedAt: Date | null = null) => ({
  id: 'member-1',
  userId: 'user-1',
  organizationId: 'org-1',
  deletedAt,
});

const invitationFixture = (overrides: Record<string, unknown> = {}) => ({
  id: 'invite-1',
  email: 'user@example.com',
  organizationId: 'org-1',
  status: 'pending',
  expiresAt: new Date(Date.now() + 60_000),
  ...overrides,
});

type Mocks = Partial<{
  ssoProviderFindUnique: ReturnType<typeof vi.fn>;
  userFindUnique: ReturnType<typeof vi.fn>;
  userDelete: ReturnType<typeof vi.fn>;
  accountCount: ReturnType<typeof vi.fn>;
  memberFindUnique: ReturnType<typeof vi.fn>;
  memberCount: ReturnType<typeof vi.fn>;
  sessionCount: ReturnType<typeof vi.fn>;
  invitationFindFirst: ReturnType<typeof vi.fn>;
}>;

const buildPrisma = (mocks: Mocks = {}) => {
  const prismaClient = createPrismaClient({ connectionString: 'postgresql://test:test@127.0.0.1:5432/test' });
  Object.defineProperty(prismaClient, 'ssoProvider', {
    value: { findUnique: mocks.ssoProviderFindUnique ?? vi.fn().mockResolvedValue(null) },
  });
  Object.defineProperty(prismaClient, 'user', {
    value: {
      findUnique: mocks.userFindUnique ?? vi.fn().mockResolvedValue(userFixture()),
      delete: mocks.userDelete ?? vi.fn().mockResolvedValue(userFixture()),
    },
  });
  Object.defineProperty(prismaClient, 'account', {
    value: { count: mocks.accountCount ?? vi.fn().mockResolvedValue(0) },
  });
  Object.defineProperty(prismaClient, 'member', {
    value: {
      findUnique: mocks.memberFindUnique ?? vi.fn().mockResolvedValue(null),
      count: mocks.memberCount ?? vi.fn().mockResolvedValue(0),
    },
  });
  Object.defineProperty(prismaClient, 'session', {
    value: { count: mocks.sessionCount ?? vi.fn().mockResolvedValue(0) },
  });
  Object.defineProperty(prismaClient, 'invitation', {
    value: { findFirst: mocks.invitationFindFirst ?? vi.fn().mockResolvedValue(null) },
  });
  return prismaClient;
};

const LINK_MESSAGE =
  'This account could not be linked automatically. Sign in with your password, then link SSO from your account settings.';

const accountRow = (providerId = 'org-1') => ({ userId: 'user-1', providerId });

describe('assertSsoAccountCreationAllowed', () => {
  it('allows account creation for a non-sso provider without loading the user', async () => {
    const ssoProviderFindUnique = vi.fn().mockResolvedValue(null);
    const userFindUnique = vi.fn();
    const prismaClient = buildPrisma({ ssoProviderFindUnique, userFindUnique });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow('credential'))).resolves.toBeUndefined();
    expect(ssoProviderFindUnique).toHaveBeenCalledWith({ where: { providerId: 'credential' } });
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it('allows account creation for an org-less sso provider', async () => {
    const ssoProviderFindUnique = vi.fn().mockResolvedValue(providerFixture({ organizationId: null }));
    const userFindUnique = vi.fn();
    const prismaClient = buildPrisma({ ssoProviderFindUnique, userFindUnique });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).resolves.toBeUndefined();
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it('links an existing user who is a live member of the provider org', async () => {
    const memberFindUnique = vi.fn().mockResolvedValue(memberFixture());
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      accountCount: vi.fn().mockResolvedValue(1),
      memberFindUnique,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).resolves.toBeUndefined();
    expect(memberFindUnique).toHaveBeenCalledWith({
      where: { userId_organizationId: { userId: 'user-1', organizationId: 'org-1' } },
    });
  });

  it('refuses to link an existing user whose only claim is a pending invitation and writes nothing', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com', new Date(Date.now() - 86_400_000))),
      accountCount: vi.fn().mockResolvedValue(2),
      invitationFindFirst: vi.fn().mockResolvedValue(invitationFixture({ email: ' User@Example.COM ' })),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { code: 'SSO_LINK_REFUSED', message: LINK_MESSAGE },
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('refuses the sso account of an existing user with a pending invitation through the account create hook', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com', new Date(Date.now() - 86_400_000))),
      accountCount: vi.fn().mockResolvedValue(1),
      invitationFindFirst: vi.fn().mockResolvedValue(invitationFixture()),
    });
    const before = createAuthClient({ prismaClient }).options.databaseHooks?.account?.create?.before;
    await expect(
      before?.(
        {
          id: 'account-1',
          userId: 'user-1',
          providerId: 'org-1',
          accountId: 'idp-user-1',
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        null,
      ),
    ).rejects.toMatchObject({ status: 'UNAUTHORIZED', body: { code: 'SSO_LINK_REFUSED', message: LINK_MESSAGE } });
  });

  it('registers a brand-new user who holds a pending invitation', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com')),
      accountCount: vi.fn().mockResolvedValue(0),
      invitationFindFirst: vi.fn().mockResolvedValue(invitationFixture()),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).resolves.toBeUndefined();
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('links a live member who also holds a pending invitation', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      accountCount: vi.fn().mockResolvedValue(1),
      memberFindUnique: vi.fn().mockResolvedValue(memberFixture()),
      invitationFindFirst: vi.fn().mockResolvedValue(invitationFixture()),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).resolves.toBeUndefined();
  });

  it('rejects an existing uninvited non-member even when the email domain matches', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com')),
      accountCount: vi.fn().mockResolvedValue(1),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toBeInstanceOf(APIError);
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      message:
        'This account could not be linked automatically. Sign in with your password, then link SSO from your account settings.',
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('rejects an existing user whose membership is soft-deleted', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      accountCount: vi.fn().mockResolvedValue(1),
      memberFindUnique: vi.fn().mockResolvedValue(memberFixture(new Date())),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
  });

  it('rejects a new user invited with an email outside the provider domain', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@other.com')),
      accountCount: vi.fn().mockResolvedValue(0),
      invitationFindFirst: vi.fn().mockResolvedValue(invitationFixture({ email: 'user@other.com' })),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'user-1' } });
  });

  it('rejects an existing invited user whose email is outside the provider domain without deleting them', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('victim@other.com', new Date(Date.now() - 86_400_000))),
      accountCount: vi.fn().mockResolvedValue(1),
      invitationFindFirst: vi.fn().mockResolvedValue(invitationFixture({ email: 'victim@other.com' })),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      message: expect.stringContaining('could not be linked automatically'),
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('rejects an existing member whose email is outside the provider domain', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@other.com')),
      accountCount: vi.fn().mockResolvedValue(1),
      memberFindUnique: vi.fn().mockResolvedValue(memberFixture()),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
  });

  it('rejects a matching-domain invitee when the provider domain is not verified', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domainVerifiedAt: null })),
      accountCount: vi.fn().mockResolvedValue(1),
      invitationFindFirst: vi.fn().mockResolvedValue(invitationFixture()),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
  });

  it('rejects a member of the organization when the provider is verified and off', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ enabled: false })),
      accountCount: vi.fn().mockResolvedValue(1),
      memberFindUnique: vi.fn().mockResolvedValue(memberFixture()),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
  });

  it('rejects and deletes a fresh new user when the provider is verified and off', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ enabled: false })),
      accountCount: vi.fn().mockResolvedValue(0),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'user-1' } });
  });

  it('rejects and deletes a fresh new user when the provider domain is not verified', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domainVerifiedAt: null })),
      accountCount: vi.fn().mockResolvedValue(0),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'user-1' } });
  });

  it('registers a new user whose email domain matches the provider domain', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@corp.example.com')),
      accountCount: vi.fn().mockResolvedValue(0),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).resolves.toBeUndefined();
  });

  it('rejects a new user on a subdomain when the provider is exact', async () => {
    const userDelete = vi.fn().mockResolvedValue(userFixture('user@corp.example.com'));
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com', exactDomain: true })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@corp.example.com')),
      accountCount: vi.fn().mockResolvedValue(0),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { code: 'SSO_SIGN_UP_REFUSED', message: 'Your account is not eligible for SSO sign-up. Ask an administrator for an invitation.' },
    });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'user-1' } });
  });

  it('registers a new user on the domain itself when the provider is exact', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com', exactDomain: true })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com')),
      accountCount: vi.fn().mockResolvedValue(0),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).resolves.toBeUndefined();
  });

  it('rejects a new user with neither invitation nor domain match and deletes the orphaned user row', async () => {
    const userDelete = vi.fn().mockResolvedValue(userFixture('user@other.com'));
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@other.com')),
      accountCount: vi.fn().mockResolvedValue(0),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { code: 'SSO_SIGN_UP_REFUSED', message: 'Your account is not eligible for SSO sign-up. Ask an administrator for an invitation.' },
    });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'user-1' } });
  });

  it('links a zero-account user who is a live member of the provider org', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com')),
      accountCount: vi.fn().mockResolvedValue(0),
      memberFindUnique: vi.fn().mockResolvedValue(memberFixture()),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).resolves.toBeUndefined();
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('rejects a zero-account user created before this sign-up without deleting the user row', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@other.com', new Date(Date.now() - 86_400_000))),
      accountCount: vi.fn().mockResolvedValue(0),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { code: 'SSO_SIGN_UP_REFUSED', message: 'Your account is not eligible for SSO sign-up. Ask an administrator for an invitation.' },
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('rejects a pre-existing zero-account user with memberships without deleting the user row', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@other.com')),
      accountCount: vi.fn().mockResolvedValue(0),
      memberCount: vi.fn().mockResolvedValue(2),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { code: 'SSO_SIGN_UP_REFUSED', message: 'Your account is not eligible for SSO sign-up. Ask an administrator for an invitation.' },
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('rejects a pre-existing zero-account user with live sessions without deleting the user row', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@other.com')),
      accountCount: vi.fn().mockResolvedValue(0),
      sessionCount: vi.fn().mockResolvedValue(1),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { code: 'SSO_SIGN_UP_REFUSED', message: 'Your account is not eligible for SSO sign-up. Ask an administrator for an invitation.' },
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('rejects a pre-existing zero-account user created outside the sign-up window without deleting the user row', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@other.com', new Date(Date.now() - 120_000))),
      accountCount: vi.fn().mockResolvedValue(0),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { code: 'SSO_SIGN_UP_REFUSED', message: 'Your account is not eligible for SSO sign-up. Ask an administrator for an invitation.' },
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('rejects a zero-account user from before this sign-up on the provider domain and keeps the user row', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com', new Date(Date.now() - 86_400_000))),
      accountCount: vi.fn().mockResolvedValue(0),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { code: 'SSO_SIGN_UP_REFUSED', message: 'Your account is not eligible for SSO sign-up. Ask an administrator for an invitation.' },
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('rejects a zero-account user on the provider domain who is a member of another organization', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com')),
      accountCount: vi.fn().mockResolvedValue(0),
      memberCount: vi.fn().mockResolvedValue(1),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
  });

  it('rejects a zero-account user on the provider domain who holds a session', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com')),
      accountCount: vi.fn().mockResolvedValue(0),
      sessionCount: vi.fn().mockResolvedValue(1),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
  });

  it('refuses a zero-account user from before this sign-up who holds a pending invitation with the link message', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com', new Date(Date.now() - 86_400_000))),
      accountCount: vi.fn().mockResolvedValue(0),
      invitationFindFirst: vi.fn().mockResolvedValue(invitationFixture()),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      body: { code: 'SSO_LINK_REFUSED', message: LINK_MESSAGE },
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('rejects a member of the organization when the host refuses the claim of the provider', async () => {
    const isClaimRefused = vi.fn().mockResolvedValue(true);
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      accountCount: vi.fn().mockResolvedValue(1),
      memberFindUnique: vi.fn().mockResolvedValue(memberFixture()),
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow(), isClaimRefused)).rejects.toMatchObject({
      status: 'FORBIDDEN',
      body: { code: 'SSO_CLAIM_REFUSED', message: 'SSO sign-in is not available for this provider' },
    });
    expect(isClaimRefused).toHaveBeenCalledWith({
      providerId: 'org-1',
      organizationId: 'org-1',
      domain: 'example.com',
      issuer: 'https://idp.example.com',
    });
  });

  it('deletes the user row that this sign-up made when the host refuses the claim of the provider', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      accountCount: vi.fn().mockResolvedValue(0),
      userDelete,
    });
    await expect(
      assertSsoAccountCreationAllowed(prismaClient, accountRow(), vi.fn().mockResolvedValue(true)),
    ).rejects.toMatchObject({ status: 'FORBIDDEN' });
    expect(userDelete).toHaveBeenCalledWith({ where: { id: 'user-1' } });
  });

  it('keeps a user row with an account when the host refuses the claim of the provider', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      accountCount: vi.fn().mockResolvedValue(1),
      userDelete,
    });
    await expect(
      assertSsoAccountCreationAllowed(prismaClient, accountRow(), vi.fn().mockResolvedValue(true)),
    ).rejects.toMatchObject({ status: 'FORBIDDEN' });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it.each<{ name: string; mocks: Mocks }>([
    { name: 'was created before the sign-up window', mocks: { userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com', new Date(Date.now() - 120_000))) } },
    { name: 'holds a membership', mocks: { memberCount: vi.fn().mockResolvedValue(1) } },
    { name: 'holds a session', mocks: { sessionCount: vi.fn().mockResolvedValue(1) } },
  ])('keeps a zero-account user row that $name when the host refuses the claim of the provider', async ({ mocks }) => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      accountCount: vi.fn().mockResolvedValue(0),
      ...mocks,
      userDelete,
    });
    await expect(
      assertSsoAccountCreationAllowed(prismaClient, accountRow(), vi.fn().mockResolvedValue(true)),
    ).rejects.toMatchObject({
      status: 'FORBIDDEN',
      body: { code: 'SSO_CLAIM_REFUSED', message: 'SSO sign-in is not available for this provider' },
    });
    expect(userDelete).not.toHaveBeenCalled();
  });

  it('links a member of the organization when the host holds no objection to the claim', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      accountCount: vi.fn().mockResolvedValue(1),
      memberFindUnique: vi.fn().mockResolvedValue(memberFixture()),
    });
    await expect(
      assertSsoAccountCreationAllowed(prismaClient, accountRow(), vi.fn().mockResolvedValue(false)),
    ).resolves.toBeUndefined();
  });

  it('queries only the pending unexpired invitation matching the email for the provider org', async () => {
    const invitationFindFirst = vi.fn().mockResolvedValue(null);
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture({ domain: 'example.com' })),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@example.com', new Date(Date.now() - 86_400_000))),
      accountCount: vi.fn().mockResolvedValue(0),
      invitationFindFirst,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
      message: expect.stringContaining('not eligible for SSO sign-up'),
    });
    expect(invitationFindFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-1',
        status: 'pending',
        expiresAt: { gt: expect.any(Date) },
        email: { equals: 'user@example.com', mode: 'insensitive' },
      },
      select: { id: true },
    });
  });

  it('rejects when the account user row is missing without attempting a delete', async () => {
    const userDelete = vi.fn();
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      userFindUnique: vi.fn().mockResolvedValue(null),
      userDelete,
    });
    await expect(assertSsoAccountCreationAllowed(prismaClient, accountRow())).rejects.toMatchObject({
      status: 'UNAUTHORIZED',
    });
    expect(userDelete).not.toHaveBeenCalled();
  });
});

describe('createSsoProvisionUserAdapter', () => {
  const provisionData = {
    user: { id: 'user-1', email: 'user@example.com' },
    userInfo: {},
    provider: { providerId: 'org-1', organizationId: 'org-1', domain: 'example.com' },
  };

  it('calls ssoProvisionUser with the user and provider identity', async () => {
    const callback = vi.fn().mockResolvedValue(undefined);
    const adapter = createSsoProvisionUserAdapter(buildPrisma(), callback);
    await adapter(provisionData);
    expect(callback).toHaveBeenCalledWith({
      userId: 'user-1',
      email: 'user@example.com',
      providerId: 'org-1',
      organizationId: 'org-1',
      domain: 'example.com',
      claims: {},
    });
  });

  it('skips providers without an organizationId', async () => {
    const callback = vi.fn();
    const adapter = createSsoProvisionUserAdapter(buildPrisma(), callback);
    await adapter({ ...provisionData, provider: { ...provisionData.provider, organizationId: undefined } });
    expect(callback).not.toHaveBeenCalled();
  });

  it('does nothing when no callback is injected', async () => {
    const adapter = createSsoProvisionUserAdapter(buildPrisma());
    await expect(adapter({})).resolves.toBeUndefined();
  });

  it('swallows callback failures for a provider that is not strict', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const adapter = createSsoProvisionUserAdapter(
      buildPrisma(),
      vi.fn().mockRejectedValue(new Error('provision failed')),
    );
    await expect(adapter(provisionData)).resolves.toBeUndefined();
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('rejects malformed provision data', async () => {
    const callback = vi.fn();
    const adapter = createSsoProvisionUserAdapter(buildPrisma(), callback);
    await expect(adapter({ user: {}, provider: {} })).rejects.toThrow();
    expect(callback).not.toHaveBeenCalled();
  });
});

describe('createAuthClient account gate wiring', () => {
  const accountFixture = {
    id: 'account-1',
    userId: 'user-1',
    providerId: 'org-1',
    accountId: 'idp-user-1',
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  it('rejects an ineligible sso account through the account create hook', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      userFindUnique: vi.fn().mockResolvedValue(userFixture('user@other.com')),
      accountCount: vi.fn().mockResolvedValue(1),
    });
    const auth = createAuthClient({ prismaClient });
    const before = auth.options.databaseHooks?.account?.create?.before;
    expect(before).toBeDefined();
    await expect(before?.(accountFixture, null)).rejects.toMatchObject({ status: 'UNAUTHORIZED' });
  });

  it('rejects the sso account of a member through the account create hook when the host refuses the claim', async () => {
    const prismaClient = buildPrisma({
      ssoProviderFindUnique: vi.fn().mockResolvedValue(providerFixture()),
      accountCount: vi.fn().mockResolvedValue(1),
      memberFindUnique: vi.fn().mockResolvedValue(memberFixture()),
    });
    const auth = createAuthClient({ prismaClient, isSsoClaimRefused: vi.fn().mockResolvedValue(true) });
    const before = auth.options.databaseHooks?.account?.create?.before;
    await expect(before?.(accountFixture, null)).rejects.toMatchObject({ status: 'FORBIDDEN' });
  });

  it('allows a credential account for a verified owner through the account create hook', async () => {
    const prismaClient = buildPrisma({ userFindUnique: vi.fn().mockResolvedValue({ emailVerified: true }) });
    const auth = createAuthClient({ prismaClient });
    const before = auth.options.databaseHooks?.account?.create?.before;
    await expect(before?.({ ...accountFixture, providerId: 'credential' }, null)).resolves.toEqual({
      data: { ...accountFixture, providerId: 'credential', idToken: null },
    });
  });

  it('refuses a credential account for an unverified owner', async () => {
    const prismaClient = buildPrisma({ userFindUnique: vi.fn().mockResolvedValue({ emailVerified: false }) });
    const auth = createAuthClient({ prismaClient });
    const before = auth.options.databaseHooks?.account?.create?.before;
    await expect(before?.({ ...accountFixture, providerId: 'credential' }, null)).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
  });

  it('refuses a credential account when the request context resolves an unverified owner', async () => {
    const findUserById = vi.fn(async () => ({ emailVerified: false }));
    const context = { context: { internalAdapter: { findUserById } } };
    await expect(
      runAccountCreateBeforeHook(
        { prismaClient: buildPrisma({}), verificationOptional: false },
        { ...accountFixture, providerId: 'credential' },
        context,
      ),
    ).rejects.toMatchObject({
      status: 'FORBIDDEN',
    });
    expect(findUserById).toHaveBeenCalledWith('user-1');
  });

  it.each([{ relaxEmailVerification: true }, { allowUnverifiedSignUp: true }])(
    'allows a credential account for an unverified owner under %o',
    async (options) => {
      const prismaClient = buildPrisma({ userFindUnique: vi.fn().mockResolvedValue({ emailVerified: false }) });
      const auth = createAuthClient({ prismaClient, ...options });
      const before = auth.options.databaseHooks?.account?.create?.before;
      await expect(before?.({ ...accountFixture, providerId: 'credential' }, null)).resolves.toEqual({
        data: { ...accountFixture, providerId: 'credential', idToken: null },
      });
    },
  );

  it('trusts the idp email_verified claim so unverified link attempts fail upstream as account_not_linked', () => {
    const auth = createAuthClient({ prismaClient: buildPrisma({}) });
    const ssoPlugin = (auth.options.plugins ?? []).find((plugin) => plugin.id === 'sso');
    expect(ssoPlugin).toMatchObject({ options: { trustEmailVerified: true } });
  });

  it('keeps implicit sso sign-up reachable with the account gate as the sign-up policy', () => {
    const auth = createAuthClient({ prismaClient: buildPrisma({}) });
    const ssoPlugin = (auth.options.plugins ?? []).find((plugin) => plugin.id === 'sso');
    expect(ssoPlugin).toMatchObject({
      options: {
        disableImplicitSignUp: false,
        provisionUserOnEveryLogin: true,
        provisionUser: expect.any(Function),
        organizationProvisioning: { disabled: true },
      },
    });
  });
});
