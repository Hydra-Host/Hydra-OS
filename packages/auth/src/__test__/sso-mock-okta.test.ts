import {
  createSsoOidcDiscovery,
  DEFAULT_OIDC_SCOPES,
  describeSsoDiscoveryError,
  encryptSsoClientSecret,
  isUnsubstitutedEntraMultiTenantIssuer,
  resolveMappedRoleIds,
  type SsoProvisionUser,
} from '@repo/sso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { createFakeOidcProvider } from './fixtures/fake-oidc-provider';
import { buildDatabase, cookieHeader, ORIGIN, tableRows, type Tables } from './sso-fake-database';

const PEPPER = 'test-pepper-test-pepper-test-pepper';
// Generic placeholder matching a real Okta custom authorization server's issuer shape, e.g.
// https://<org>.okta.com/oauth2/<as-id>.
const ISSUER = 'https://mock-okta.example.com/oauth2/mock-as';
const PROVIDER_ID = 'org-okta';
const CLIENT_ID = 'mock-okta-client-id';
const CLIENT_SECRET = 'mock-okta-client-secret';

// Okta is fully standards-compliant OIDC (docs/sso.md: no known gotchas) -- a compliant-baseline
// test against its real discovery shape, where extra vendor fields/claims must not break discovery or claim mapping.
describe('okta (real discovery document shape, fully compliant)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('completes discovery, authorize, token and userinfo, and creates a session', async () => {
    const provider = createFakeOidcProvider({
      issuer: ISSUER,
      // Okta's org authorization server accepts a broader scope set than our app ever
      // requests (DEFAULT_OIDC_SCOPES is openid/email/profile only).
      acceptedScopes: ['openid', 'profile', 'email', 'address', 'phone', 'offline_access'],
      discovery: {
        // A slice of Okta's real discovery document: extra auth methods, claims and
        // vendor-only endpoints our discovery code never reads.
        token_endpoint_auth_methods_supported: [
          'client_secret_basic',
          'client_secret_post',
          'client_secret_jwt',
          'private_key_jwt',
          'none',
        ],
        claims_supported: [
          'sub',
          'iss',
          'auth_time',
          'amr',
          'idp',
          'name',
          'nickname',
          'preferred_username',
          'given_name',
          'family_name',
          'zoneinfo',
          'locale',
          'updated_at',
          'email',
          'email_verified',
          'at_hash',
          'c_hash',
        ],
        response_modes_supported: ['query', 'fragment', 'form_post', 'okta_post_message'],
        code_challenge_methods_supported: ['S256'],
        request_parameter_supported: false,
        request_uri_parameter_supported: true,
        introspection_endpoint: `${ISSUER}/introspect`,
        revocation_endpoint: `${ISSUER}/revoke`,
        end_session_endpoint: `${ISSUER}/logout`,
      },
      // Okta-shaped ID token claims: version marker, auth method reference, identity provider
      // id and auth_time alongside the usual profile claims.
      claims: {
        sub: 'okta-subject-1',
        email: 'ada@acme-okta.test',
        email_verified: true,
        name: 'Ada Oktagon',
        preferred_username: 'ada@acme-okta.test',
        given_name: 'Ada',
        family_name: 'Oktagon',
        ver: 1,
        amr: ['pwd'],
        idp: 'mock-okta-idp-1',
        auth_time: Math.floor(Date.now() / 1000),
      },
    });
    const restore = provider.install();

    // 1. Discovery -- the same call OrganizationSsoService.discoverOrReject makes when an admin
    // registers a provider.
    const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
    const discovered = await discover(ISSUER);
    expect(discovered).toMatchObject({
      issuer: ISSUER,
      authorizationEndpoint: provider.authorizationEndpoint,
      tokenEndpoint: provider.tokenEndpoint,
      userInfoEndpoint: provider.userInfoEndpoint,
      jwksEndpoint: provider.jwksEndpoint,
    });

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
          id: 'provider-okta-1',
          providerId: PROVIDER_ID,
          issuer: ISSUER,
          domain: 'acme-okta.test',
          organizationId: 'org-okta-1',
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
    // Our app only ever requests DEFAULT_OIDC_SCOPES; confirm it never asks Okta for
    // offline_access even though this (unlike Google/Cognito) would be accepted here.
    expect((authorizeUrl.searchParams.get('scope') ?? '').split(' ')).toEqual([...DEFAULT_OIDC_SCOPES]);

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
    expect(tables.user?.[0]).toMatchObject({ email: 'ada@acme-okta.test', name: 'Ada Oktagon' });
    const account = tables.account?.find((row) => row['providerId'] === PROVIDER_ID);
    expect(account).toMatchObject({ userId: tables.user?.[0]?.['id'] });

    restore();
  });

  it('does not misclassify an Okta issuer as an unsubstituted Entra multi-tenant one', () => {
    // Reuses sso-oidc-compat.ts's own check: guards organization-sso-provider.writer.ts's
    // discoverOrReject against misfiring its Entra-only guard on a valid Okta issuer.
    expect(isUnsubstitutedEntraMultiTenantIssuer(ISSUER)).toBe(false);
    expect(describeSsoDiscoveryError(new Error('unrelated network error'))).toBeNull();
  });

  describe('role-claim mapping end-to-end (discovery -> authorize -> token -> userinfo -> provisioning)', () => {
    const ROLE_ISSUER = 'https://mock-okta.example.com/oauth2/mock-as-roles';
    const ROLE_PROVIDER_ID = 'org-okta-roles';
    const ADMIN_ROLE_ID = 'role-admin';
    const DEFAULT_ROLE_ID = 'role-member-default';
    const ROLES_CLAIM_NAME = 'groups';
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

    // Okta's custom Authorization Server groups claim was confirmed (via a raw token exchange
    // against the real IdP) to be on the ID token; userinfo has a different, unmapped group here.
    it('resolves the mapped role from the ID token groups claim, even though userinfo carries a different value', async () => {
      const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
      const tables: Tables = { user: [], account: [], session: [], verification: [], member: [], invitation: [], ssoProvider: [] };

      const provider = createFakeOidcProvider({
        issuer: ROLE_ISSUER,
        claims: {
          sub: 'okta-subject-roles-1',
          email: 'ada@acme-okta.test',
          email_verified: true,
          name: 'Ada Oktagon',
          groups: ['Admin'],
        },
        // Stale/unmapped value: proves the app never queries this, since userInfoEndpoint is omitted below.
        userinfo: {
          sub: 'okta-subject-roles-1',
          email: 'ada@acme-okta.test',
          email_verified: true,
          name: 'Ada Oktagon',
          groups: ['Everyone'],
        },
      });
      const restore = provider.install();
      const discovered = await discover(ROLE_ISSUER);

      tableRows(tables, 'ssoProvider').push({
        id: 'provider-okta-roles-1',
        providerId: ROLE_PROVIDER_ID,
        issuer: ROLE_ISSUER,
        domain: 'acme-okta.test',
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
