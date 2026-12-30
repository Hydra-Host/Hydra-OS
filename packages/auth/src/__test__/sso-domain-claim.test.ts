import { afterEach, describe, expect, it, vi } from 'vitest';
import { attemptSsoSignIn, memberRow, ORIGIN, PROVIDER_ID, providerRow, type Row } from './sso-fake-database';

const VICTIM_EMAIL = 'victim@acme.test';

const victimSeed = (overrides: { email?: string; member?: boolean } = {}) => {
  const email = overrides.email ?? VICTIM_EMAIL;
  return {
    user: [
      {
        id: 'victim-1',
        email,
        emailVerified: true,
        name: 'Vic Tim',
        firstName: 'Vic',
        lastName: 'Tim',
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-01'),
      },
    ],
    account: [{ id: 'cred-1', userId: 'victim-1', providerId: 'credential', accountId: 'victim-1' }],
    member: overrides.member ? [memberRow('victim-1', 'org-1', [])] : [],
    invitation: [
      {
        id: 'inv-1',
        email,
        organizationId: 'org-1',
        status: 'pending',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    ],
  };
};

const assertedClaims = (email: string): Row => ({
  sub: 'attacker-controlled-subject',
  email,
  email_verified: true,
  name: 'Vic Tim',
});

const ssoAccounts = (tables: Record<string, Row[]>) =>
  (tables['account'] ?? []).filter((account) => account['providerId'] === PROVIDER_ID);

const refused = (result: Awaited<ReturnType<typeof attemptSsoSignIn>>): boolean =>
  result.callback === null || (result.callback.headers.get('location') ?? '').includes('error=');

describe('a provider that has not proven its domain', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('cannot take over an existing account by inviting its owner and asserting the owner email', async () => {
    const result = await attemptSsoSignIn(assertedClaims(VICTIM_EMAIL), {
      seed: { ...victimSeed(), ssoProvider: [providerRow({ domainVerifiedAt: null })] },
    });

    expect(ssoAccounts(result.tables)).toHaveLength(0);
    expect(result.callback?.headers.getSetCookie().join(';') ?? '').not.toContain('session_token');
    expect(refused(result)).toBe(true);
  });

  it('cannot create or sign in a new user through the claimed domain', async () => {
    const result = await attemptSsoSignIn(assertedClaims('new.hire@acme.test'), {
      seed: { ssoProvider: [providerRow({ domainVerifiedAt: null })] },
    });

    expect(result.tables['user']).toHaveLength(0);
    expect(refused(result)).toBe(true);
  });

  it('is refused at the start of an email-driven sign-in', async () => {
    const result = await attemptSsoSignIn(assertedClaims(VICTIM_EMAIL), {
      seed: { ...victimSeed(), ssoProvider: [providerRow({ domainVerifiedAt: null })] },
      body: { email: VICTIM_EMAIL, callbackURL: `${ORIGIN}/` },
    });

    expect(result.start.status).toBe(403);
  });
});

describe('a provider that has proven its domain', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does not link an existing user who is only invited, and leaves the invitation pending', async () => {
    const result = await attemptSsoSignIn(assertedClaims(VICTIM_EMAIL), {
      seed: { ...victimSeed(), ssoProvider: [providerRow()] },
    });

    expect(ssoAccounts(result.tables)).toHaveLength(0);
    expect(refused(result)).toBe(true);
    expect(result.callback?.headers.getSetCookie().join(';') ?? '').not.toContain('session_token');
    expect(result.tables['invitation']).toEqual([expect.objectContaining({ id: 'inv-1', status: 'pending' })]);
  });

  it('links an existing member whose email is on the verified domain', async () => {
    const result = await attemptSsoSignIn(assertedClaims(VICTIM_EMAIL), {
      seed: { ...victimSeed({ member: true }), ssoProvider: [providerRow()] },
    });

    expect(refused(result)).toBe(false);
    expect(ssoAccounts(result.tables)).toEqual([expect.objectContaining({ userId: 'victim-1' })]);
  });

  it('links a subdomain email of the verified domain', async () => {
    const email = 'victim@eu.acme.test';
    const result = await attemptSsoSignIn(assertedClaims(email), {
      seed: { ...victimSeed({ email, member: true }), ssoProvider: [providerRow()] },
    });

    expect(refused(result)).toBe(false);
    expect(ssoAccounts(result.tables)).toHaveLength(1);
  });

  it('does not link a subdomain email when the provider is exact', async () => {
    const email = 'victim@eu.acme.test';
    const result = await attemptSsoSignIn(assertedClaims(email), {
      seed: { ...victimSeed({ email }), ssoProvider: [providerRow({ exactDomain: true })] },
    });

    expect(ssoAccounts(result.tables)).toHaveLength(0);
    expect(refused(result)).toBe(true);
  });

  it('does not link an invited existing user whose email is outside the verified domain', async () => {
    const email = 'victim@elsewhere.test';
    const result = await attemptSsoSignIn(assertedClaims(email), {
      seed: { ...victimSeed({ email }), ssoProvider: [providerRow()] },
    });

    expect(ssoAccounts(result.tables)).toHaveLength(0);
    expect(refused(result)).toBe(true);
  });

  it('signs a domain-routed sign-in in through the verified provider when another org holds an unverified claim', async () => {
    const squatter = providerRow({
      id: 'provider-squatter',
      providerId: 'org-squatter',
      organizationId: 'org-2',
      domainVerifiedAt: null,
    });
    const result = await attemptSsoSignIn(assertedClaims(VICTIM_EMAIL), {
      seed: { ...victimSeed({ member: true }), ssoProvider: [squatter, providerRow()] },
      body: { email: VICTIM_EMAIL, callbackURL: `${ORIGIN}/` },
    });

    expect(refused(result)).toBe(false);
    expect(ssoAccounts(result.tables)).toHaveLength(1);
  });
});
