import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { buildDatabase, cookieHeader, ORIGIN, providerRow, stubIdp, type Row, type Tables } from './sso-fake-database';

// Proves the shared `/sso/callback` route resolves each org's own provider via OAuth `state`,
// with no cross-organization confusion, by running two orgs' sign-ins through it in one test.
describe('shared sso callback across multiple organizations', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const signInAndCallback = async (
    auth: ReturnType<typeof createAuthClient>,
    providerId: string,
    claims: Row,
  ) => {
    stubIdp(claims);
    const start = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/sign-in/sso`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ providerId, callbackURL: `${ORIGIN}/` }),
      }),
    );
    expect(start.status).toBe(200);
    const authorizeUrl = new URL((await start.json()).url);
    // The shared route, exactly as a real IdP would redirect back to it — no providerId in the path.
    return auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/sso/callback?code=auth-code&state=${authorizeUrl.searchParams.get('state')}`, {
        headers: { cookie: cookieHeader(start), origin: ORIGIN },
      }),
    );
  };

  it('signs in two different organizations through the same callback URL without mixing them up', async () => {
    const tables: Tables = {
      user: [],
      account: [],
      session: [],
      verification: [],
      member: [],
      invitation: [],
      ssoProvider: [
        providerRow({ id: 'provider-a', providerId: 'org-alpha', organizationId: 'org-alpha', domain: 'alpha.test' }),
        providerRow({ id: 'provider-b', providerId: 'org-beta', organizationId: 'org-beta', domain: 'beta.test' }),
      ],
    };
    const auth = createAuthClient({ prismaClient: buildDatabase(tables), relaxRateLimit: true });

    const alphaClaims = { sub: 'alpha-subject', email: 'ada@alpha.test', email_verified: true, name: 'Ada Alpha' };
    const betaClaims = { sub: 'beta-subject', email: 'bea@beta.test', email_verified: true, name: 'Bea Beta' };

    const alphaCallback = await signInAndCallback(auth, 'org-alpha', alphaClaims);
    expect(alphaCallback.status).toBe(302);
    expect(alphaCallback.headers.get('location')).toBe(`${ORIGIN}/`);

    const betaCallback = await signInAndCallback(auth, 'org-beta', betaClaims);
    expect(betaCallback.status).toBe(302);
    expect(betaCallback.headers.get('location')).toBe(`${ORIGIN}/`);

    expect(tables['user']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ email: 'ada@alpha.test' }),
        expect.objectContaining({ email: 'bea@beta.test' }),
      ]),
    );
    expect(tables['user']).toHaveLength(2);

    const alphaUser = tables['user']?.find((user) => user['email'] === 'ada@alpha.test');
    const betaUser = tables['user']?.find((user) => user['email'] === 'bea@beta.test');
    const alphaAccount = tables['account']?.find((account) => account['providerId'] === 'org-alpha');
    const betaAccount = tables['account']?.find((account) => account['providerId'] === 'org-beta');

    // Each account is linked to its own organization's provider and its own user — not swapped.
    expect(alphaAccount).toMatchObject({ providerId: 'org-alpha', userId: alphaUser?.['id'] });
    expect(betaAccount).toMatchObject({ providerId: 'org-beta', userId: betaUser?.['id'] });
    expect(tables['account']?.filter((account) => account['providerId'] === 'org-alpha')).toHaveLength(1);
    expect(tables['account']?.filter((account) => account['providerId'] === 'org-beta')).toHaveLength(1);
    expect(tables['session']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: alphaUser?.['id'], ssoProviderId: 'org-alpha' }),
        expect.objectContaining({ userId: betaUser?.['id'], ssoProviderId: 'org-beta' }),
      ]),
    );
    expect(tables['session']).toHaveLength(2);
  });

  it('rejects org beta sign-in through the shared callback once its provider is disabled, without affecting org alpha', async () => {
    const tables: Tables = {
      user: [],
      account: [],
      session: [],
      verification: [],
      member: [],
      invitation: [],
      ssoProvider: [
        providerRow({ id: 'provider-a', providerId: 'org-alpha', organizationId: 'org-alpha', domain: 'alpha.test' }),
        providerRow({
          id: 'provider-b',
          providerId: 'org-beta',
          organizationId: 'org-beta',
          domain: 'beta.test',
          enabled: false,
        }),
      ],
    };
    const auth = createAuthClient({ prismaClient: buildDatabase(tables), relaxRateLimit: true });

    const alphaClaims = { sub: 'alpha-subject', email: 'ada@alpha.test', email_verified: true, name: 'Ada Alpha' };
    const alphaCallback = await signInAndCallback(auth, 'org-alpha', alphaClaims);
    expect(alphaCallback.status).toBe(302);

    // org-beta's provider is disabled: /sign-in/sso itself refuses before a state ever exists.
    const betaStart = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/sign-in/sso`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ providerId: 'org-beta', callbackURL: `${ORIGIN}/` }),
      }),
    );
    expect(betaStart.status).toBe(403);
    expect(tables['account']?.filter((account) => account['providerId'] === 'org-alpha')).toHaveLength(1);
    expect(tables['account']?.filter((account) => account['providerId'] === 'org-beta')).toHaveLength(0);
  });
});
