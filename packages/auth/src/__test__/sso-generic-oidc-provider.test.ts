import { createSsoOidcDiscovery, DEFAULT_OIDC_SCOPES, encryptSsoClientSecret } from '@repo/sso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { createFakeOidcProvider } from './fixtures/fake-oidc-provider';
import { buildDatabase, cookieHeader, ORIGIN, type Tables } from './sso-fake-database';

const PEPPER = 'test-pepper-test-pepper-test-pepper';
const ISSUER = 'https://mock-idp.example.com';
const PROVIDER_ID = 'org-generic';
const CLIENT_ID = 'mock-client-id';
const CLIENT_SECRET = 'mock-client-secret';

// Proves the harness end to end against a spec-compliant IdP with no quirks: discovery ->
// authorize -> token -> userinfo -> session created. Real-provider tests add one quirky field.
describe('generic oidc provider (fully compliant, no quirks)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('completes discovery, authorize, token and userinfo, and creates a session', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      // acme.test is the org's own email domain, independent of the IdP's issuer domain, and
      // must match the SSO provider row's `domain` below.
      claims: { sub: 'generic-subject-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Generic' },
    });
    const restore = provider.install();

    // 1. Discovery -- the same call `OrganizationSsoProviderWriter.discoverOrReject` makes when an admin registers a provider.
    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const discovered = await discover(ISSUER);
    expect(discovered).toMatchObject({
      issuer: ISSUER,
      authorizationEndpoint: provider.authorizationEndpoint,
      tokenEndpoint: provider.tokenEndpoint,
      userInfoEndpoint: provider.userInfoEndpoint,
      jwksEndpoint: provider.jwksEndpoint,
    });

    // 2. Seed the organization's SSO provider row the way the service writes it: discovered endpoints + skipDiscovery.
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

    // 3. Sign-in start: better-auth builds the authorize URL locally, no network call yet.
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

    // 4. Authorize: follow the redirect exactly as a browser would, hitting the fake IdP's real /authorize endpoint.
    const authorizeResponse = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(authorizeResponse.status).toBe(302);
    const redirectLocation = new URL(authorizeResponse.headers.get('location') ?? '');
    expect(redirectLocation.searchParams.get('error')).toBeNull();
    expect(redirectLocation.searchParams.get('code')).toBeTruthy();

    // 5. Callback: better-auth itself fetches /token then /userinfo against the fake IdP, then creates the session.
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

  it('rejects an unsupported scope at /authorize with invalid_scope, without touching the database', async () => {
    const provider = createFakeOidcProvider({ issuer: ISSUER, acceptedScopes: ['openid', 'email', 'profile'] });
    const restore = provider.install();

    const redirectUri = `${ORIGIN}/api/v1/auth/sso/callback`;
    const authorizeUrl = new URL(provider.authorizationEndpoint);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', redirectUri);
    authorizeUrl.searchParams.set('scope', 'openid email profile offline_access');
    authorizeUrl.searchParams.set('state', 'state-1');

    const response = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.searchParams.get('error')).toBe('invalid_scope');
    expect(location.searchParams.get('code')).toBeNull();

    restore();
  });
});
