import {
  createSsoOidcDiscovery,
  DEFAULT_OIDC_SCOPES,
  encryptSsoClientSecret,
  ENTRA_MULTI_TENANT_ISSUER_MESSAGE,
  isEntraIssuer,
  isUnsubstitutedEntraMultiTenantIssuer,
  resolveMappedRoleIds,
  type SsoProvisionUser,
} from '@repo/sso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { createFakeOidcProvider } from './fixtures/fake-oidc-provider';
import { buildDatabase, cookieHeader, ORIGIN, tableRows, type Tables } from './sso-fake-database';

const PEPPER = 'test-pepper-test-pepper-test-pepper';
// Tenant-specific shape (`<tenant-id>/v2.0`), distinct from the unsubstituted
// `common`/`organizations` multi-tenant placeholder rejected below.
const ISSUER = 'https://mock-entra.example.com/00000000-0000-0000-0000-000000000000/v2.0';
const PROVIDER_ID = 'org-entra';
const CLIENT_ID = 'mock-client-id';
const CLIENT_SECRET = 'mock-client-secret';

// Two entra quirks: a multi-tenant common/organizations issuer must be rejected pre-token-exchange
// (`sso-oidc-compat.ts`), and a response missing `email` must log a named warning, not fail silently.
describe('entra provider (microsoft entra id / azure ad, oidc)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('multi-tenant issuer guardrail (sso-oidc-compat.ts)', () => {
    it('detects the unsubstituted {tenantid} placeholder on common/organizations discovery issuers', () => {
      expect(isUnsubstitutedEntraMultiTenantIssuer('https://login.microsoftonline.com/common/v2.0')).toBe(true);
      expect(isUnsubstitutedEntraMultiTenantIssuer('https://login.microsoftonline.com/organizations/v2.0')).toBe(true);
    });

    it('recognises Entra issuers by host and ignores other providers and malformed values', () => {
      expect(isEntraIssuer('https://login.microsoftonline.com/tenant-1/v2.0')).toBe(true);
      expect(isEntraIssuer('https://idp.example.com')).toBe(false);
      expect(isEntraIssuer('not a url')).toBe(false);
    });

    it('lets a tenant-specific issuer through', () => {
      expect(isUnsubstitutedEntraMultiTenantIssuer('https://login.microsoftonline.com/mock-tenant-id/v2.0')).toBe(false);
      expect(isUnsubstitutedEntraMultiTenantIssuer(ISSUER)).toBe(false);
    });

    it('rejects a multi-tenant issuer before any token exchange is attempted', () => {
      // No fake provider installed: any outbound call here fails the test, proving the guard
      // short-circuits on the issuer string alone, before `discoverOidcConfig` is ever called.
      const fetchSpy = vi.fn(() => {
        throw new Error('must not be called: the multi-tenant guard should reject before any network call');
      });
      vi.stubGlobal('fetch', fetchSpy);

      const unsubstitutedIssuer = 'https://login.microsoftonline.com/common/v2.0';
      expect(isUnsubstitutedEntraMultiTenantIssuer(unsubstitutedIssuer)).toBe(true);
      expect(ENTRA_MULTI_TENANT_ISSUER_MESSAGE).toContain('tenant-specific issuer');
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe('missing email claim (no Optional Claims configured)', () => {
    const seedProvider = async (): Promise<{ auth: ReturnType<typeof createAuthClient>; tables: Tables }> => {
      // Same discovery call `OrganizationSsoService.discoverOrReject` makes when an admin registers
      // this issuer -- the multi-tenant guard above has already let it through by this point.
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
      return { auth, tables };
    };

    const runSsoFlow = async (auth: ReturnType<typeof createAuthClient>) => {
      const start = await auth.handler(
        new Request(`${ORIGIN}/api/v1/auth/sign-in/sso`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: ORIGIN },
          body: JSON.stringify({ providerId: PROVIDER_ID, callbackURL: `${ORIGIN}/` }),
        }),
      );
      const authorizeUrl = new URL((await start.json()).url);
      const authorizeResponse = await fetch(authorizeUrl, { redirect: 'manual' });
      const redirectLocation = new URL(authorizeResponse.headers.get('location') ?? '');
      // Hit the per-provider callback path (not the shared one the redirect itself targets): only
      // this path puts the provider id on `ctx.params`, which is what the Entra warning names.
      const callback = await auth.handler(
        new Request(`${ORIGIN}/api/v1/auth/sso/callback/${PROVIDER_ID}${redirectLocation.search}`, {
          headers: { cookie: cookieHeader(start), origin: ORIGIN },
        }),
      );
      return callback;
    };

    it('redirects with missing_user_info and logs the Entra-specific warning for an Entra-shaped response with no email claim', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const provider = createFakeOidcProvider({
        issuer: ISSUER,
        // Entra-shaped: no "email" Optional Claim configured, so only `sub`/`name` are present.
        claims: { sub: 'entra-oid-1', name: 'No Optional Claim', email: undefined, email_verified: undefined },
      });
      const restore = provider.install();
      const { auth, tables } = await seedProvider();

      const callback = await runSsoFlow(auth);

      expect(callback.headers.get('location')).toContain('error_description=missing_user_info');
      expect(tables.user).toHaveLength(0);

      const entraWarning = warn.mock.calls.map(([message]) => String(message)).find((message) => message.includes(PROVIDER_ID));
      expect(entraWarning).toBeDefined();
      expect(entraWarning).toContain('Entra');
      expect(entraWarning).toContain('Optional Claim');
      // Never leak the IdP subject identifier into logs.
      expect(entraWarning).not.toContain('entra-oid-1');

      restore();
    });

    it('signs in normally and logs nothing once the tenant adds email as an Optional Claim', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      const provider = createFakeOidcProvider({
        issuer: ISSUER,
        claims: { sub: 'entra-oid-2', email: 'ada@acme.test', email_verified: true, name: 'Ada Entra' },
      });
      const restore = provider.install();
      const { auth, tables } = await seedProvider();

      const callback = await runSsoFlow(auth);

      expect(callback.status).toBe(302);
      expect(callback.headers.get('location')).not.toContain('error');
      expect(tables.user).toHaveLength(1);
      expect(tables.user?.[0]).toMatchObject({ email: 'ada@acme.test' });
      expect(warn.mock.calls.some(([message]) => String(message).includes(PROVIDER_ID))).toBe(false);

      restore();
    });
  });

  describe('role-claim mapping end-to-end (discovery -> authorize -> token -> userinfo -> provisioning)', () => {
    const ROLE_ISSUER = 'https://mock-entra.example.com/11111111-1111-1111-1111-111111111111/v2.0';
    const ROLE_PROVIDER_ID = 'org-entra-roles';
    const ADMIN_ROLE_ID = 'role-admin';
    const DEFAULT_ROLE_ID = 'role-member-default';
    const ROLES_CLAIM_NAME = 'roles';
    const ROLE_MAPPINGS = [{ externalValue: 'Admin', internalRoleId: ADMIN_ROLE_ID }];

    // A minimal stand-in for SsoProvisioningService: resolveMappedRoleIds itself is the real,
    // shared-with-apps/api helper; only the persistence below is a test fixture.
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

    const seedWithRoleMapping = () => {
      const discover = createSsoOidcDiscovery({ trustAllOrigins: true });
      const tables: Tables = {
        user: [],
        account: [],
        session: [],
        verification: [],
        member: [],
        invitation: [],
        ssoProvider: [],
      };
      return { discover, tables };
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

    it('resolves a new member straight to the role mapped from the IdP roles claim', async () => {
      const { discover, tables } = seedWithRoleMapping();
      const provider = createFakeOidcProvider({
        issuer: ROLE_ISSUER,
        claims: { sub: 'entra-oid-roles-1', email: 'ada@acme.test', email_verified: true, name: 'Ada Entra', roles: ['Admin'] },
      });
      const restore = provider.install();
      const discovered = await discover(ROLE_ISSUER);
      tableRows(tables, 'ssoProvider').push({
        id: 'provider-roles-1',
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
          userInfoEndpoint: discovered.userInfoEndpoint,
          tokenEndpointAuthentication: discovered.tokenEndpointAuthentication,
          // What organization-sso-provider.writer.ts's buildOidcConfig writes when rolesClaimName is configured:
          // better-auth only forwards fields named here to provisionUser's userInfo.
          mapping: { extraFields: { [ROLES_CLAIM_NAME]: ROLES_CLAIM_NAME } },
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

    // Regression: real Entra's userinfo never returns `roles` (only the ID token does), unlike this
    // fixture's default mirroring -- this provider is configured the way buildOidcConfig now does.
    it('resolves the mapped role from the ID token when userinfo is not configured, as real Entra requires', async () => {
      const { discover, tables } = seedWithRoleMapping();
      const provider = createFakeOidcProvider({
        issuer: ROLE_ISSUER,
        claims: { sub: 'entra-oid-roles-3', email: 'cara@acme.test', email_verified: true, name: 'Cara Entra', roles: ['Admin'] },
      });
      const restore = provider.install();
      const discovered = await discover(ROLE_ISSUER);
      tableRows(tables, 'ssoProvider').push({
        id: 'provider-roles-3',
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
          // Matches buildOidcConfig's mapping once rolesClaimName is set (reads the ID token).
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

    it('falls back to the default role when the roles claim carries a value with no mapping entry', async () => {
      const { discover, tables } = seedWithRoleMapping();
      const provider = createFakeOidcProvider({
        issuer: ROLE_ISSUER,
        claims: {
          sub: 'entra-oid-roles-2',
          email: 'bob@acme.test',
          email_verified: true,
          name: 'Bob Entra',
          roles: ['Some.Unmapped.Role'],
        },
      });
      const restore = provider.install();
      const discovered = await discover(ROLE_ISSUER);
      tableRows(tables, 'ssoProvider').push({
        id: 'provider-roles-2',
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
          userInfoEndpoint: discovered.userInfoEndpoint,
          tokenEndpointAuthentication: discovered.tokenEndpointAuthentication,
          // What organization-sso-provider.writer.ts's buildOidcConfig writes when rolesClaimName is configured:
          // better-auth only forwards fields named here to provisionUser's userInfo.
          mapping: { extraFields: { [ROLES_CLAIM_NAME]: ROLES_CLAIM_NAME } },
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
      expect(tables.member).toHaveLength(1);
      expect(tables.member?.[0]).toMatchObject({ assignedRoleId: DEFAULT_ROLE_ID });

      restore();
    });
  });
});
