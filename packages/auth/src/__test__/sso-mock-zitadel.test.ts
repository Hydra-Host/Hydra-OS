import { createSsoOidcDiscovery, DEFAULT_OIDC_SCOPES, encryptSsoClientSecret } from '@repo/sso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { createFakeOidcProvider } from './fixtures/fake-oidc-provider';
import { buildDatabase, cookieHeader, ORIGIN, type Tables } from './sso-fake-database';

const PEPPER = 'test-pepper-test-pepper-test-pepper';
const ISSUER = 'https://mock-zitadel.example.com';
const PROVIDER_ID = 'org-zitadel';
const CLIENT_ID = 'mock-zitadel-client-id';
const CLIENT_SECRET = 'mock-zitadel-client-secret';
const REDIRECT_URI = `${ORIGIN}/api/v1/auth/sso/callback/${PROVIDER_ID}`;

// Zitadel omits email/profile claims from the ID token unless "ID Token User Info Assertion" is
// enabled (verified live). better-auth falls back to /userinfo for them by itself, no app code change.
describe('zitadel oidc (id token omits email/profile, userinfo supplies them)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('ID token carries only sub -- no email or profile claims', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      claims: { sub: 'zitadel-subject-1', email: undefined, email_verified: undefined, name: undefined },
      userinfo: { sub: 'zitadel-subject-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Zitadel' },
    });
    const restore = provider.install();

    const authorizeUrl = new URL(provider.authorizationEndpoint);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', REDIRECT_URI);
    authorizeUrl.searchParams.set('scope', DEFAULT_OIDC_SCOPES.join(' '));
    authorizeUrl.searchParams.set('state', 'probe-state');

    const authorizeResponse = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(authorizeResponse.status).toBe(302);
    const code = new URL(authorizeResponse.headers.get('location') ?? '').searchParams.get('code');
    expect(code).toBeTruthy();

    const tokenResponse = await fetch(provider.tokenEndpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: code ?? '', redirect_uri: REDIRECT_URI }),
    });
    const { id_token: idToken } = await tokenResponse.json();
    const [, encodedPayload] = String(idToken).split('.');
    if (!encodedPayload) throw new Error('expected the id token to carry a payload segment');
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));

    expect(payload.sub).toBe('zitadel-subject-1');
    expect(payload.email).toBeUndefined();
    expect(payload.email_verified).toBeUndefined();
    expect(payload.name).toBeUndefined();

    restore();
  });

  it('signs in successfully, pulling email and name from userinfo since the ID token omits them', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      // Same omission as the probe above: only `/userinfo` carries this org's email and name.
      claims: { sub: 'zitadel-subject-2', email: undefined, email_verified: undefined, name: undefined },
      userinfo: { sub: 'zitadel-subject-2', email: 'grace@acme.test', email_verified: true, name: 'Grace Zitadel' },
    });
    const restore = provider.install();

    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const discovered = await discover(ISSUER);

    const tables: Tables = {
      user: [],
      account: [],
      session: [],
      verification: [],
      member: [],
      invitation: [],
      ssoProvider: [
        {
          id: 'provider-1',
          providerId: PROVIDER_ID,
          issuer: ISSUER,
          domain: 'acme.test',
          organizationId: 'org-1',
          userId: null,
          enabled: true,
          required: false,
          domainVerifiedAt: new Date(),
          createdAt: new Date(),
          updatedAt: new Date(),
          samlConfig: null,
          oidcConfig: JSON.stringify({
            clientId: CLIENT_ID,
            clientSecret: encryptSsoClientSecret(PEPPER, CLIENT_SECRET),
            issuer: ISSUER,
            skipDiscovery: true,
            scopes: [...DEFAULT_OIDC_SCOPES],
            discoveryEndpoint: discovered.discoveryEndpoint,
            authorizationEndpoint: discovered.authorizationEndpoint,
            tokenEndpoint: discovered.tokenEndpoint,
            jwksEndpoint: discovered.jwksEndpoint,
            userInfoEndpoint: discovered.userInfoEndpoint,
            tokenEndpointAuthentication: discovered.tokenEndpointAuthentication,
          }),
        },
      ],
    };
    const auth = createAuthClient({ prismaClient: buildDatabase(tables), ssoSecretPepper: PEPPER, relaxRateLimit: true });

    const start = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/sign-in/sso`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ providerId: PROVIDER_ID, callbackURL: `${ORIGIN}/` }),
      }),
    );
    expect(start.status).toBe(200);
    const authorizeUrl = new URL((await start.json()).url);

    const authorizeResponse = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(authorizeResponse.status).toBe(302);
    const redirectLocation = new URL(authorizeResponse.headers.get('location') ?? '');
    expect(redirectLocation.searchParams.get('error')).toBeNull();

    const callback = await auth.handler(
      new Request(`${ORIGIN}${redirectLocation.pathname}${redirectLocation.search}`, {
        headers: { cookie: cookieHeader(start), origin: ORIGIN },
      }),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`${ORIGIN}/`);

    // Session created, with the claims that only /userinfo carried -- proves the fallback ran
    // rather than the sign-in having silently dropped the user's email and name.
    expect(tables.user).toHaveLength(1);
    expect(tables.user?.[0]).toMatchObject({ email: 'grace@acme.test', name: 'Grace Zitadel' });
    const account = tables.account?.find((row) => row['providerId'] === PROVIDER_ID);
    expect(account).toMatchObject({ userId: tables.user?.[0]?.['id'] });

    // Direct proof the fallback endpoint was actually hit, not just available.
    const requestedUrls = vi
      .mocked(fetch)
      .mock.calls.map(([input]) => (input instanceof Request ? input.url : String(input)));
    expect(requestedUrls.some((url) => url.startsWith(provider.userInfoEndpoint))).toBe(true);

    restore();
  });
});
