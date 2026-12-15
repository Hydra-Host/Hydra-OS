import { DiscoveryError } from '@better-auth/sso';
import {
  createSsoOidcDiscovery,
  DEFAULT_OIDC_SCOPES,
  describeSsoDiscoveryError,
  encryptSsoClientSecret,
  resolveMappedRoleIds,
  type SsoProvisionUser,
} from '@repo/sso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { createFakeOidcProvider } from './fixtures/fake-oidc-provider';
import { buildDatabase, cookieHeader, ORIGIN, tableRows, type Tables } from './sso-fake-database';

const PEPPER = 'test-pepper-test-pepper-test-pepper';
// Generic placeholder matching a real Keycloak issuer's realm-path shape, e.g.
// https://host/realms/<realm>.
const ISSUER = 'https://mock-keycloak.example.com/realms/mock-realm';
const PROVIDER_ID = 'org-keycloak';
const CLIENT_ID = 'mock-keycloak-client-id';
const CLIENT_SECRET = 'mock-keycloak-client-secret';

// A reverse-proxied Keycloak with a KC_HOSTNAME mismatch advertises its own internal hostname as
// `issuer`, failing the library's issuer-equality check; `discoverOrReject` maps that to a curated hint via `describeSsoDiscoveryError`.
describe('keycloak (reverse-proxy issuer mismatch + discovery error mapping)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('maps a KC_HOSTNAME-style issuer mismatch to the curated reverse-proxy message, without leaking the raw issuer values', async () => {
    const internalIssuer = 'http://keycloak-internal.mock-cluster.local:8080/realms/mock-realm';
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      // Served at the public ISSUER origin, but the document's own `issuer` field still reflects
      // Keycloak's internal view of itself -- the KC_HOSTNAME drift this test models.
      discovery: { issuer: internalIssuer },
    });
    const restore = provider.install();

    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const error = await discover(ISSUER).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DiscoveryError);
    expect((error as DiscoveryError).code).toBe('issuer_mismatch');

    const message = describeSsoDiscoveryError(error);
    expect(message).toContain('reverse-proxy hostname mismatch');
    expect(message).toContain('KC_HOSTNAME');
    // The curated message is static -- it must never echo the internal hostname back to the admin.
    expect(message).not.toContain(internalIssuer);
    expect(message).not.toContain('keycloak-internal');

    restore();
  });

  it('maps a discovery document missing required fields (stripped by a misconfigured proxy) to the curated incomplete-discovery message', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      // A reverse proxy rewriting response bodies can drop fields it doesn't recognize --
      // here the JWKS URI never reaches the admin's browser/server.
      discovery: { jwks_uri: null },
    });
    const restore = provider.install();

    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const error = await discover(ISSUER).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DiscoveryError);
    expect((error as DiscoveryError).code).toBe('discovery_incomplete');
    expect(describeSsoDiscoveryError(error)).toContain('missing required fields');

    restore();
  });

  // discovery_invalid_url mapping is pinned by packages/sso/src/__test__/sso-oidc-compat.test.ts
  // (not harness-servable here: normalizeUrl re-resolves unparseable endpoints as paths).

  it('falls back to the generic discovery message for an unmapped code (wrong realm path -> 404)', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      // A typo'd or not-yet-created realm is the most common real "it just doesn't work" case,
      // and Keycloak answers it with a plain 404, not a curated OIDC discovery error.
      discoveryResponse: { status: 404 },
    });
    const restore = provider.install();

    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const error = await discover(ISSUER).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(DiscoveryError);
    expect((error as DiscoveryError).code).toBe('discovery_not_found');
    // Not one of the curated codes in SAFE_DISCOVERY_ERROR_MESSAGES: the caller (discoverOrReject)
    // must fall back to its own generic "could not discover" message instead of this null.
    expect(describeSsoDiscoveryError(error)).toBeNull();

    restore();
  });

  it('completes discovery, authorize, token and userinfo once KC_HOSTNAME is correctly aligned with the issuer, and creates a session', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      claims: { sub: 'keycloak-subject-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Keycloak' },
    });
    const restore = provider.install();

    // 1. Discovery -- the same call `OrganizationSsoService.discoverOrReject` makes when an admin registers a provider.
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

  describe('role-claim mapping end-to-end (discovery -> authorize -> token -> userinfo -> provisioning)', () => {
    const ROLE_ISSUER = 'https://mock-keycloak.example.com/realms/mock-realm-roles';
    const ROLE_PROVIDER_ID = 'org-keycloak-roles';
    const ADMIN_ROLE_ID = 'role-admin';
    const DEFAULT_ROLE_ID = 'role-member-default';
    const ROLES_CLAIM_NAME = 'roles';
    const ROLE_MAPPINGS = [{ externalValue: 'admin', internalRoleId: ADMIN_ROLE_ID }];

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

    // Confirmed via a raw ROPC exchange that the roles protocol-mapper claim ("Add to ID token"
    // enabled) lands on the ID token; userinfo carries a different, unmapped value here.
    it('resolves the mapped role from the ID token roles claim, even though userinfo carries a different value', async () => {
      const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
      const tables: Tables = { user: [], account: [], session: [], verification: [], member: [], invitation: [], ssoProvider: [] };

      const provider = createFakeOidcProvider({
        issuer: ROLE_ISSUER,
        claims: {
          sub: 'keycloak-subject-roles-1',
          email: 'ada@acme.test',
          email_verified: true,
          name: 'Ada Keycloak',
          roles: ['admin'],
        },
        // Stale/unmapped value: proves the app never queries this, since userInfoEndpoint is omitted below.
        userinfo: {
          sub: 'keycloak-subject-roles-1',
          email: 'ada@acme.test',
          email_verified: true,
          name: 'Ada Keycloak',
          roles: ['user'],
        },
      });
      const restore = provider.install();
      const discovered = await discover(ROLE_ISSUER);

      tableRows(tables, 'ssoProvider').push({
        id: 'provider-keycloak-roles-1',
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
