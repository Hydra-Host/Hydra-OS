import {
  createSsoOidcDiscovery,
  DEFAULT_OIDC_SCOPES,
  encryptSsoClientSecret,
  resolveMappedRoleIds,
  type SsoProvisionUser,
} from '@repo/sso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { createFakeOidcProvider } from './fixtures/fake-oidc-provider';
import { buildDatabase, cookieHeader, ORIGIN, tableRows, type Tables } from './sso-fake-database';

const PEPPER = 'test-pepper-test-pepper-test-pepper';
const ISSUER = 'https://mock-authentik.example.com';
const PROVIDER_ID = 'org-authentik';
const CLIENT_ID = 'mock-client-id';
const CLIENT_SECRET = 'mock-client-secret';

// Authentik's default scope mapping: given_name falls back to the full name, family_name is
// omitted, and it always sends preferred_username and groups alongside the standard claims.
const authentikClaims = {
  sub: 'authentik-subject-1',
  email: 'ada@acme.test',
  email_verified: true,
  name: 'Ada Authentik',
  given_name: 'Ada Authentik',
  preferred_username: 'ada',
  groups: ['default-users'],
};

// Authentik's real discovery document advertises its own vendor scope and a wider claims list
// than the three scopes we request; neither should perturb discovery or sign-in.
const AUTHENTIK_DISCOVERY_OVERRIDES = {
  scopes_supported: ['openid', 'email', 'profile', 'goauthentik.io/api'],
  claims_supported: [
    'sub',
    'email',
    'email_verified',
    'name',
    'given_name',
    'family_name',
    'preferred_username',
    'groups',
  ],
};

// Authentik is fully standards-compliant OIDC (verified live): a compliant-baseline regression
// test, like sso-generic-oidc-provider.test.ts, grounded in Authentik's own discovery/claims shape.
describe('authentik oidc provider (compliant baseline, real discovery/claims shape)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('completes discovery, authorize, token and userinfo, and creates a session', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      claims: authentikClaims,
      discovery: AUTHENTIK_DISCOVERY_OVERRIDES,
    });
    const restore = provider.install();

    // 1. Discovery -- the same call OrganizationSsoService.discoverOrReject makes when an admin
    // registers a provider.
    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const discovered = await discover(ISSUER);
    expect(discovered).toMatchObject({
      issuer: provider.issuer,
      authorizationEndpoint: provider.authorizationEndpoint,
      tokenEndpoint: provider.tokenEndpoint,
      userInfoEndpoint: provider.userInfoEndpoint,
      jwksEndpoint: provider.jwksEndpoint,
    });
    // The vendor-specific scope Authentik advertises surfaces in discovery but never forces its
    // way into what we actually request at /authorize.
    expect(discovered.scopesSupported).toEqual(expect.arrayContaining(['goauthentik.io/api']));

    // 2. Seed the organization's SSO provider row the way the service writes it: discovered
    // endpoints + skipDiscovery.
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
          issuer: provider.issuer,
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
            issuer: provider.issuer,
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
    expect(authorizeUrl.origin).toBe(new URL(provider.issuer).origin);
    // Only the three default scopes are ever requested, never Authentik's own vendor scope.
    expect((authorizeUrl.searchParams.get('scope') ?? '').split(' ').sort()).toEqual([...DEFAULT_OIDC_SCOPES].sort());

    // 4. Authorize: follow the redirect exactly as a browser would, hitting the fake IdP's real
    // /authorize endpoint.
    const authorizeResponse = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(authorizeResponse.status).toBe(302);
    const redirectLocation = new URL(authorizeResponse.headers.get('location') ?? '');
    expect(redirectLocation.searchParams.get('error')).toBeNull();
    expect(redirectLocation.searchParams.get('code')).toBeTruthy();

    // 5. Callback: better-auth itself fetches /token then /userinfo against the fake IdP, then
    // creates the session.
    const callback = await auth.handler(
      new Request(`${ORIGIN}${redirectLocation.pathname}${redirectLocation.search}`, {
        headers: { cookie: cookieHeader(start), origin: ORIGIN },
      }),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`${ORIGIN}/`);

    expect(tables.user).toHaveLength(1);
    // Regression for Authentik's default profile mapping: given_name equals the full name and
    // family_name is absent; name-derivation must still split "Ada Authentik" into first/last.
    expect(tables.user?.[0]).toMatchObject({
      email: 'ada@acme.test',
      firstName: 'Ada',
      lastName: 'Authentik',
      emailVerified: true,
    });
    const account = tables.account?.find((row) => row['providerId'] === PROVIDER_ID);
    expect(account).toMatchObject({ userId: tables.user?.[0]?.['id'] });

    restore();
  });

  describe('role-claim mapping end-to-end (discovery -> authorize -> token -> userinfo -> provisioning)', () => {
    const ROLE_ISSUER = 'https://mock-authentik-roles.example.com';
    const ROLE_PROVIDER_ID = 'org-authentik-roles';
    const ADMIN_ROLE_ID = 'role-admin';
    const DEFAULT_ROLE_ID = 'role-member-default';
    const ROLES_CLAIM_NAME = 'groups';
    const ROLE_MAPPINGS = [{ externalValue: 'admins', internalRoleId: ADMIN_ROLE_ID }];

    // Minimal stand-in for SsoProvisioningService, as in sso-mock-entra.test.ts.
    const buildRoleMappingProvisionUser = (tables: Tables): SsoProvisionUser => {
      return async ({ userId, organizationId, claims }) => {
        const [roleId] = resolveMappedRoleIds(claims, ROLES_CLAIM_NAME, ROLE_MAPPINGS);
        tableRows(tables, 'member').push({
          id: crypto.randomUUID(),
          userId,
          organizationId,
          role: 'Member',
          assignedRoleId: roleId ?? DEFAULT_ROLE_ID,
          deletedAt: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      };
    };

    const runSsoFlow = async (auth: ReturnType<typeof createAuthClient>) => {
      const start = await auth.handler(
        new Request(`${ORIGIN}/api/v1/auth/sign-in/sso`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          body: JSON.stringify({ providerId: ROLE_PROVIDER_ID, callbackURL: `${ORIGIN}/` }),
        }),
      );
      const authorizeUrl = new URL((await start.json()).url);
      const authorizeResponse = await fetch(authorizeUrl, { redirect: 'manual' });
      const redirectLocation = new URL(authorizeResponse.headers.get('location') ?? '');
      return auth.handler(
        new Request(`${ORIGIN}/api/v1/auth/sso/callback/${ROLE_PROVIDER_ID}${redirectLocation.search}`, {
          headers: { cookie: cookieHeader(start), origin: ORIGIN },
        }),
      );
    };

    // Confirmed via a raw OIDC exchange that groups lands on the ID token because the provider has
    // "Include claims in id_token" (include_claims_in_id_token) enabled; userinfo has a different group.
    it('resolves the mapped role from the ID token groups claim, even though userinfo carries a different value', async () => {
      const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
      const tables: Tables = { user: [], account: [], session: [], verification: [], member: [], invitation: [], ssoProvider: [] };

      const provider = createFakeOidcProvider({
        issuer: ROLE_ISSUER,
        claims: {
          sub: 'authentik-subject-roles-1',
          email: 'ada@acme.test',
          email_verified: true,
          name: 'Ada Authentik',
          groups: ['admins'],
        },
        // Stale/unmapped value: proves the app never queries this, since userInfoEndpoint is omitted below.
        userinfo: {
          sub: 'authentik-subject-roles-1',
          email: 'ada@acme.test',
          email_verified: true,
          name: 'Ada Authentik',
          groups: ['default-users'],
        },
      });
      const restore = provider.install();
      const discovered = await discover(ROLE_ISSUER);

      tableRows(tables, 'ssoProvider').push({
        id: 'provider-authentik-roles-1',
        providerId: ROLE_PROVIDER_ID,
        issuer: ROLE_ISSUER,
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
          issuer: ROLE_ISSUER,
          skipDiscovery: true,
          scopes: [...DEFAULT_OIDC_SCOPES],
          discoveryEndpoint: discovered.discoveryEndpoint,
          authorizationEndpoint: discovered.authorizationEndpoint,
          tokenEndpoint: discovered.tokenEndpoint,
          jwksEndpoint: discovered.jwksEndpoint,
          // No userInfoEndpoint: buildOidcConfig omits it once rolesClaimName is set.
          tokenEndpointAuthentication: discovered.tokenEndpointAuthentication,
          mapping: { id: 'sub', email: 'email', name: 'name', extraFields: { [ROLES_CLAIM_NAME]: ROLES_CLAIM_NAME } },
        }),
      });

      const ssoProvisionUser = buildRoleMappingProvisionUser(tables);
      const auth = createAuthClient({
        prismaClient: buildDatabase(tables),
        ssoSecretPepper: PEPPER,
        relaxRateLimit: true,
        ssoProvisionUser,
      });

      const callback = await runSsoFlow(auth);

      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).not.toContain('error');
      expect(tables.user).toHaveLength(1);
      expect(tables.member).toHaveLength(1);
      expect(tables.member?.[0]).toMatchObject({ organizationId: 'org-1', assignedRoleId: ADMIN_ROLE_ID });

      restore();
    });
  });
});
