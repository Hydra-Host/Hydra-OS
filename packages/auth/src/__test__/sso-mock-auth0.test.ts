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
// Auth0's real issuer shape: https://<tenant>.<region>.auth0.com/ (always a trailing slash in
// the discovery document's `issuer`). Fully generic placeholder, never a real tenant.
const ISSUER = 'https://mock-tenant.mock-region.mock-auth0.example.com/';
const PROVIDER_ID = 'org-auth0';
const CLIENT_ID = 'mock-auth0-client-id';
const CLIENT_SECRET = 'mock-auth0-client-secret';

// Auth0 is fully spec-compliant with no known quirks; this baseline uses its real discovery
// document shape (trailing-slash issuer, extra vendor fields) instead of the harness's minimal defaults.
describe('auth0 (standards-compliant, no known quirks)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('completes discovery, authorize, token and userinfo against a realistic discovery document, and creates a session', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      // acme.test is the org's own email domain, independent of the IdP's issuer domain, and
      // must match the SSO provider row's `domain` below.
      claims: { sub: 'auth0|mock-subject-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Auth0' },
      discovery: {
        // Vendor fields a real Auth0 tenant's discovery document includes that the harness's
        // generated default omits -- the discovery + sign-in flow must ignore these, not choke.
        end_session_endpoint: `${ISSUER.replace(/\/$/, '')}/v2/logout`,
        device_authorization_endpoint: `${ISSUER.replace(/\/$/, '')}/oauth/device/code`,
        mfa_challenge_endpoint: `${ISSUER.replace(/\/$/, '')}/mfa/challenge`,
        scopes_supported: [...DEFAULT_OIDC_SCOPES, 'offline_access', 'address', 'phone', 'read:current_user'],
        claims_supported: ['sub', 'email', 'email_verified', 'name', 'nickname', 'picture', 'updated_at'],
        request_uri_parameter_supported: false,
      },
    });
    const restore = provider.install();

    // 1. Discovery -- the same call `OrganizationSsoService.discoverOrReject` makes when an admin registers a provider.
    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const discovered = await discover(ISSUER);
    // Auth0's `issuer` claim carries no trailing slash even though the dashboard "Domain" does.
    expect(discovered).toMatchObject({
      issuer: provider.issuer,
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
    const requestedScopes = (authorizeUrl.searchParams.get('scope') ?? '').split(' ').filter(Boolean);
    expect(requestedScopes).not.toContain('offline_access');

    // 4. Authorize: follow the redirect exactly as a browser would, hitting the fake IdP's real /authorize endpoint.
    // Auth0 accepts every scope we request, so this must succeed with a code, not an invalid_scope redirect.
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

  it('rejects a scope outside the standard set at /authorize with invalid_scope, same as any compliant IdP', async () => {
    const provider = createFakeOidcProvider({ issuer: ISSUER, acceptedScopes: [...DEFAULT_OIDC_SCOPES] });
    const restore = provider.install();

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
    expect(location.searchParams.get('code')).toBeNull();

    restore();
  });

  describe('role-claim mapping end-to-end (discovery -> authorize -> token -> userinfo -> provisioning)', () => {
    // No trailing slash (unlike ISSUER above): the ID-token-only path does an exact match
    // against the signed `iss` claim, which fake-oidc-provider.ts always trims.
    const ROLE_ISSUER = 'https://mock-tenant-roles.mock-region.mock-auth0.example.com';
    const ROLE_PROVIDER_ID = 'org-auth0-roles';
    const ADMIN_ROLE_ID = 'role-admin';
    const DEFAULT_ROLE_ID = 'role-member-default';
    // Auth0 custom claims must be namespaced (a URI) or the IdP silently drops them.
    const ROLES_CLAIM_NAME = 'https://brokkr.app/roles';
    const ROLE_MAPPINGS = [{ externalValue: 'Admin', internalRoleId: ADMIN_ROLE_ID }];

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

    // Auth0's post-login Action used api.idToken.setCustomClaim(...) -- explicitly places the
    // custom role claim on the ID token only. userinfo omits it entirely here, matching that reality.
    it('resolves the mapped role from the ID token custom claim set by the post-login Action', async () => {
      const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
      const tables: Tables = { user: [], account: [], session: [], verification: [], member: [], invitation: [], ssoProvider: [] };

      const provider = createFakeOidcProvider({
        issuer: ROLE_ISSUER,
        claims: {
          sub: 'auth0|mock-subject-roles-1',
          email: 'ada@acme.test',
          email_verified: true,
          name: 'Ada Auth0',
          [ROLES_CLAIM_NAME]: ['Admin'],
        },
        // The Action never set this via api.accessToken.setCustomClaim, so userinfo never carries it.
        userinfo: { sub: 'auth0|mock-subject-roles-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Auth0' },
      });
      const restore = provider.install();
      const discovered = await discover(ROLE_ISSUER);

      tableRows(tables, 'ssoProvider').push({
        id: 'provider-auth0-roles-1',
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
