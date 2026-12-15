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
// Generic placeholder matching Cognito's real issuer shape (region/pool-id path segment), e.g.
// https://cognito-idp.<region>.amazonaws.com/<region>_<poolid>.
const ISSUER = 'https://mock-cognito.example.com/us-east-2_mockpool';
const PROVIDER_ID = 'org-cognito';
const CLIENT_ID = 'mock-cognito-client-id';
const CLIENT_SECRET = 'mock-cognito-client-secret';
const REDIRECT_URI = `${ORIGIN}/api/v1/auth/sso/callback/${PROVIDER_ID}`;

const seedTables = (discovered: Awaited<ReturnType<ReturnType<typeof createSsoOidcDiscovery>>>): Tables => ({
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
        // Always DEFAULT_OIDC_SCOPES -- the same value organization-sso-provider.writer.ts's buildOidcConfig writes.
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
});

// Cognito rejects offline_access like Google (DEFAULT_OIDC_SCOPES trims it). Its "Login pages" tab
// Profile checkbox, unchecked, silently drops `name` claims -- broke a new user's first sign-in.
describe('cognito oidc provider (offline_access rejection + profile-scope-omits-name quirk)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('completes discovery, authorize, token and userinfo, and creates a session when Profile is enabled', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      acceptedScopes: ['openid', 'email', 'profile'],
      claims: { sub: 'cognito-subject-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Cognito' },
    });
    const restore = provider.install();

    // Discovery -- the same call OrganizationSsoService.discoverOrReject makes when an admin registers Cognito.
    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const discovered = await discover(ISSUER);
    expect(discovered).toMatchObject({
      issuer: ISSUER,
      authorizationEndpoint: provider.authorizationEndpoint,
      tokenEndpoint: provider.tokenEndpoint,
      userInfoEndpoint: provider.userInfoEndpoint,
      jwksEndpoint: provider.jwksEndpoint,
    });

    const tables = seedTables(discovered);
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
    expect(authorizeUrl.origin).toBe(new URL(ISSUER).origin);
    expect((authorizeUrl.searchParams.get('scope') ?? '').split(' ')).not.toContain('offline_access');

    // Follow the redirect exactly as a browser would, hitting the fake Cognito's real /authorize endpoint.
    const authorizeResponse = await fetch(authorizeUrl, { redirect: 'manual' });
    expect(authorizeResponse.status).toBe(302);
    const redirectLocation = new URL(authorizeResponse.headers.get('location') ?? '');
    expect(redirectLocation.searchParams.get('error')).toBeNull();
    expect(redirectLocation.searchParams.get('code')).toBeTruthy();

    // better-auth itself fetches /token then /userinfo against the fake Cognito, then creates the session.
    const callback = await auth.handler(
      new Request(`${ORIGIN}${redirectLocation.pathname}${redirectLocation.search}`, {
        headers: { cookie: cookieHeader(start), origin: ORIGIN },
      }),
    );
    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe(`${ORIGIN}/`);

    expect(tables.user).toHaveLength(1);
    expect(tables.user?.[0]).toMatchObject({ email: 'ada@acme.test', firstName: 'Ada', lastName: 'Cognito' });
    const account = tables.account?.find((row) => row['providerId'] === PROVIDER_ID);
    expect(account).toMatchObject({ userId: tables.user?.[0]?.['id'] });

    restore();
  });

  it('rejects offline_access at /authorize with invalid_scope, just as real Cognito does', async () => {
    const provider = createFakeOidcProvider({ issuer: ISSUER, acceptedScopes: ['openid', 'email', 'profile'] });
    const restore = provider.install();

    // Built by hand (not through our service) specifically to prove the fake IdP enforces the same
    // rejection real Cognito enforces -- the regression `DEFAULT_OIDC_SCOPES` guards against.
    const authorizeUrl = new URL(provider.authorizationEndpoint);
    authorizeUrl.searchParams.set('response_type', 'code');
    authorizeUrl.searchParams.set('client_id', CLIENT_ID);
    authorizeUrl.searchParams.set('redirect_uri', REDIRECT_URI);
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

  it('fails a new user\'s first sign-in with a clear message when Profile is unchecked and no name claim arrives', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      acceptedScopes: ['openid', 'email', 'profile'],
      // The scope request itself still succeeds (Cognito doesn't reject it) -- only the claims are
      // affected, exactly like an app client whose "Login pages" tab has Profile unchecked.
      claims: { sub: 'cognito-subject-2', email: 'grace@acme.test', email_verified: true, name: undefined },
    });
    const restore = provider.install();

    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const discovered = await discover(ISSUER);
    const tables = seedTables(discovered);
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

    // Surfaces the same clear, actionable message deriveUserName throws -- not a generic 500 or a
    // silently-blank name -- and never creates the half-provisioned user.
    expect(callback.headers.get('location')).toContain('error=A+name+is+required+to+create+a+user.');
    expect(tables.user).toHaveLength(0);

    restore();
  });

  describe('role-claim mapping end-to-end (discovery -> authorize -> token -> userinfo -> provisioning)', () => {
    const ROLE_ISSUER = 'https://mock-cognito.example.com/us-east-2_mockpoolroles';
    const ROLE_PROVIDER_ID = 'org-cognito-roles';
    const ADMIN_ROLE_ID = 'role-admin';
    const DEFAULT_ROLE_ID = 'role-member-default';
    const ROLES_CLAIM_NAME = 'cognito:groups';
    // Verified live against a real AWS Cognito User Pool (see 7e4ac2913's commit message).
    const ROLE_MAPPINGS = [{ externalValue: 'boss-sso-test-admins', internalRoleId: ADMIN_ROLE_ID }];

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

    // cognito:groups is a native, ID-token-only claim -- never on userinfo by design, confirmed
    // as the root cause 7e4ac2913 fixed. userinfo omits it entirely here, matching that reality.
    it('resolves the mapped role from the ID token cognito:groups claim, which userinfo never carries', async () => {
      const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
      const tables: Tables = { user: [], account: [], session: [], verification: [], member: [], invitation: [], ssoProvider: [] };

      const provider = createFakeOidcProvider({
        issuer: ROLE_ISSUER,
        claims: {
          sub: 'cognito-subject-roles-1',
          email: 'ada@acme.test',
          email_verified: true,
          name: 'Ada Cognito',
          'cognito:groups': ['boss-sso-test-admins'],
        },
        // Cognito's userinfo endpoint never returns cognito:groups at all, regardless of app config.
        userinfo: { sub: 'cognito-subject-roles-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Cognito' },
      });
      const restore = provider.install();
      const discovered = await discover(ROLE_ISSUER);

      tableRows(tables, 'ssoProvider').push({
        id: 'provider-cognito-roles-1',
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
