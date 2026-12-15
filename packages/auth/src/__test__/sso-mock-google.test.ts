import { createSsoOidcDiscovery, DEFAULT_OIDC_SCOPES, encryptSsoClientSecret } from '@repo/sso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { createFakeOidcProvider } from './fixtures/fake-oidc-provider';
import { buildDatabase, cookieHeader, ORIGIN, type Tables } from './sso-fake-database';

const PEPPER = 'test-pepper-test-pepper-test-pepper';
const ISSUER = 'https://mock-google.example.com';
const PROVIDER_ID = 'org-google';
const CLIENT_ID = 'mock-google-client-id';
const CLIENT_SECRET = 'mock-google-client-secret';

// Google's real /authorize rejects `offline_access` with `invalid_scope`, which is why
// `DEFAULT_OIDC_SCOPES` excludes it (see `sso-oidc-compat.ts`); this models that rejection.
describe('google oidc provider (rejects offline_access)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const buildGoogleProvider = () =>
    createFakeOidcProvider({
      issuer: ISSUER,
      // Mirrors Google's real accepted scope set -- no offline_access.
      acceptedScopes: ['openid', 'email', 'profile'],
      claims: { sub: 'google-subject-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Google' },
    });

  it('completes discovery, authorize, token and userinfo using our actual scopes, and creates a session', async () => {
    const provider = buildGoogleProvider();
    const restore = provider.install();

    // organization-sso-provider.writer.ts's buildOidcConfig always overwrites scopes with this constant.
    expect([...DEFAULT_OIDC_SCOPES]).toEqual(['openid', 'email', 'profile']);

    // 1. Discovery -- the same call OrganizationSsoService.discoverOrReject makes when an admin registers Google.
    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const discovered = await discover(ISSUER);
    expect(discovered).toMatchObject({
      issuer: ISSUER,
      authorizationEndpoint: provider.authorizationEndpoint,
      tokenEndpoint: provider.tokenEndpoint,
      userInfoEndpoint: provider.userInfoEndpoint,
      jwksEndpoint: provider.jwksEndpoint,
    });

    // 2. Seed the organization's SSO provider row the way the service writes it: discovered endpoints +
    // DEFAULT_OIDC_SCOPES, never a stale offline_access carried forward from `extra.base`.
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

    // 3. Sign-in start: better-auth builds the authorize URL locally from the stored scopes, no network call yet.
    const start = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/sign-in/sso`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ providerId: PROVIDER_ID, callbackURL: `${ORIGIN}/` }),
      }),
    );
    expect(start.status).toBe(200);
    const authorizeUrl = new URL((await start.json()).url);
    expect(authorizeUrl.origin).toBe(new URL(ISSUER).origin);
    expect((authorizeUrl.searchParams.get('scope') ?? '').split(' ')).not.toContain('offline_access');

    // 4. Authorize: follow the redirect exactly as a browser would, hitting the fake Google's real /authorize endpoint.
    const authorizeResponse = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(authorizeResponse.status).toBe(302);
    const redirectLocation = new URL(authorizeResponse.headers.get('location') ?? '');
    expect(redirectLocation.searchParams.get('error')).toBeNull();
    expect(redirectLocation.searchParams.get('code')).toBeTruthy();

    // 5. Callback: better-auth itself fetches /token then /userinfo against the fake Google, then creates the session.
    const callback = await auth.handler(
      new Request(`${ORIGIN}${redirectLocation.pathname}${redirectLocation.search}`, {
        headers: { cookie: cookieHeader(start), origin: ORIGIN },
      }),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`${ORIGIN}/`);

    expect(tables.user).toHaveLength(1);
    expect(tables.user?.[0]).toMatchObject({ email: 'ada@acme.test' });
    const account = tables.account?.find((row) => row['providerId'] === PROVIDER_ID);
    expect(account).toMatchObject({ userId: tables.user?.[0]?.['id'] });

    restore();
  });

  it('would reject with invalid_scope if offline_access were ever requested, just as real Google does', async () => {
    const provider = buildGoogleProvider();
    const restore = provider.install();

    // Built by hand (not through our service) to prove the fake IdP rejects offline_access like real Google.
    const redirectUri = `${ORIGIN}/api/v1/auth/sso/callback`;
    const authorizeUrl = new URL(provider.authorizationEndpoint);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('scope', [...DEFAULT_OIDC_SCOPES, 'offline_access'].join(' '));
    authorizeUrl.searchParams.set('state', 'state-1');

    const response = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.searchParams.get('error')).toBe('invalid_scope');
    expect(location.searchParams.get('error_description')).toContain('offline_access');
    expect(location.searchParams.get('code')).toBeNull();

    restore();
  });
});
