// Signs in through the hub against replies recorded from real identity providers. Names, ids and domains in
// corpus/sso are replaced, and each ID token is signed again with a key of the test.
import { readdirSync, readFileSync } from 'node:fs';
import {
  createSsoOidcDiscovery,
  DEFAULT_OIDC_SCOPES,
  ENTRA_EMAIL_VERIFIED_CLAIM,
  encryptSsoClientSecret,
} from '@repo/sso';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAuthClient } from '../index';
import { readRecording, replayRecording, type Recording } from './fixtures/recorded-oidc-provider';
import { buildDatabase, cookieHeader, ORIGIN, PEPPER, PROVIDER_ID, type Row, type Tables } from './sso-fake-database';

const CORPUS = new URL('./corpus/sso/', import.meta.url);
const EMAIL = 'ada@acme.test';
const ENTRA = 'entra';

const PROVIDERS = [
  { name: 'auth0', emailVerified: true, emailInIdToken: true },
  { name: 'authentik', emailVerified: false, emailInIdToken: true },
  { name: ENTRA, emailVerified: false, emailInIdToken: true },
  { name: 'keycloak', emailVerified: true, emailInIdToken: true },
  { name: 'zitadel', emailVerified: true, emailInIdToken: false },
];

const PUBLIC_HOSTS = ['auth0.com', 'graph.microsoft.com', 'login.microsoftonline.com', 'mtlsauth.microsoft.com', 'pas.windows.net'];
const EXAMPLE_HOSTS = [
  'authentik.example.com',
  'cdn.example.com',
  'example-tenant.us.auth0.com',
  'keycloak.example.com',
  'zitadel.example.com',
];

const clientIdOf = ({ idToken: { claims } }: Recording) => (Array.isArray(claims.aud) ? claims.aud[0] : claims.aud);

async function signInWith(
  name: string,
  source: 'userinfo' | 'id-token',
  { changedClaims = {}, user = [] }: { changedClaims?: Record<string, unknown>; user?: Row[] } = {},
) {
  const recorded = readRecording(name);
  const claims = { ...recorded.idToken.claims, ...changedClaims };
  const recording: Recording = { ...recorded, idToken: { ...recorded.idToken, claims } };
  const replay = replayRecording(recording);
  const discovered = await createSsoOidcDiscovery({ trustAllOrigins: true })(recording.discovery.issuer);
  const tables: Tables = {
    user,
    account: [],
    session: [],
    verification: [],
    member: [],
    invitation: [],
    ssoProvider: [
      {
        id: 'provider-1',
        providerId: PROVIDER_ID,
        issuer: discovered.issuer,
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
          clientId: clientIdOf(recording),
          clientSecret: encryptSsoClientSecret(PEPPER, 'client-secret'),
          issuer: discovered.issuer,
          skipDiscovery: true,
          scopes: [...DEFAULT_OIDC_SCOPES],
          discoveryEndpoint: discovered.discoveryEndpoint,
          authorizationEndpoint: discovered.authorizationEndpoint,
          tokenEndpoint: discovered.tokenEndpoint,
          jwksEndpoint: discovered.jwksEndpoint,
          tokenEndpointAuthentication: discovered.tokenEndpointAuthentication,
          userInfoEndpoint: source === 'userinfo' ? discovered.userInfoEndpoint : undefined,
          mapping:
            source === 'userinfo'
              ? undefined
              : {
                  email: 'email',
                  name: 'name',
                  ...(name === ENTRA ? { emailVerified: ENTRA_EMAIL_VERIFIED_CLAIM } : {}),
                },
        }),
      },
    ],
  };
  const auth = createAuthClient({ prismaClient: buildDatabase(tables), ssoSecretPepper: PEPPER, relaxRateLimit: true });
  const start = async () => {
    const response = await auth.handler(
      new Request(`${ORIGIN}/api/v1/auth/sign-in/sso`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: ORIGIN },
        body: JSON.stringify({ providerId: PROVIDER_ID, callbackURL: `${ORIGIN}/` }),
      }),
    );
    const { url } = await response.json();
    return { authorizeUrl: new URL(url), cookie: cookieHeader(response) };
  };
  const finish = async (reply: Record<string, string>) => {
    const { authorizeUrl, cookie } = await start();
    const response = await auth.handler(
      new Request(`${ORIGIN}${replay.redirect(authorizeUrl, reply)}`, { headers: { cookie, origin: ORIGIN } }),
    );
    return new URL(response.headers.get('location') ?? '');
  };
  return { recording, replay, tables, discovered, finish };
}

describe('sso against recorded identity providers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('has a case for each recording', () => {
    const files = readdirSync(CORPUS).map((file) => file.replace('.json', ''));

    expect(files.sort()).toEqual(PROVIDERS.map(({ name }) => name).sort());
  });

  it.each(PROVIDERS)('$name: signs in through the userinfo endpoint', async ({ name, emailVerified }) => {
    const { recording, tables, finish, discovered } = await signInWith(name, 'userinfo');

    expect(discovered.issuer).toBe(recording.discovery.issuer);
    expect((await finish(recording.callback)).href).toBe(`${ORIGIN}/`);
    expect(tables.user).toEqual([expect.objectContaining({ email: EMAIL, name: 'Ada Example', emailVerified })]);
    expect(tables.account).toEqual([
      expect.objectContaining({ providerId: PROVIDER_ID, accountId: recording.idToken.claims.sub }),
    ]);
    expect(tables.session).toHaveLength(1);
  });

  it.each(PROVIDERS.filter(({ emailInIdToken }) => emailInIdToken))(
    '$name: signs in from the ID token alone, as a roles claim needs',
    async ({ name, emailVerified }) => {
      const { recording, replay, tables, finish } = await signInWith(name, 'id-token');

      expect((await finish(recording.callback)).href).toBe(`${ORIGIN}/`);
      expect(tables.user).toEqual([expect.objectContaining({ email: EMAIL, emailVerified })]);
      expect(replay.requestedUrls()).toContain(recording.discovery.jwks_uri);
      expect(replay.requestedUrls()).not.toContain(recording.discovery.userinfo_endpoint);
    },
  );

  it.each(PROVIDERS.filter(({ emailInIdToken }) => !emailInIdToken))(
    '$name: refuses a sign-in from the ID token alone, because it holds no email',
    async ({ name }) => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { recording, tables, finish } = await signInWith(name, 'id-token');

      expect((await finish(recording.callback)).searchParams.get('error_description')).toBe('missing_user_info');
      expect(tables.user).toEqual([]);
      expect(tables.session).toEqual([]);
    },
  );

  describe('the verified email claim of Entra', () => {
    const existingUser = (): Row => ({
      id: 'user-1',
      email: EMAIL,
      emailVerified: true,
      name: 'Ada Example',
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    it('is a boolean in the recording', () => {
      expect(readRecording(ENTRA).idToken.claims[ENTRA_EMAIL_VERIFIED_CLAIM]).toBe(false);
    });

    it.each([true, false])('gives a new user the value of the claim: %s', async (verified) => {
      const { recording, tables, finish } = await signInWith(ENTRA, 'id-token', {
        changedClaims: { [ENTRA_EMAIL_VERIFIED_CLAIM]: verified },
      });

      expect((await finish(recording.callback)).href).toBe(`${ORIGIN}/`);
      expect(tables.user).toEqual([expect.objectContaining({ email: EMAIL, emailVerified: verified })]);
    });

    it('links the account that a person already has when the claim is true', async () => {
      const { recording, tables, finish } = await signInWith(ENTRA, 'id-token', {
        changedClaims: { [ENTRA_EMAIL_VERIFIED_CLAIM]: true },
        user: [existingUser()],
      });

      expect((await finish(recording.callback)).href).toBe(`${ORIGIN}/`);
      expect(tables.user).toHaveLength(1);
      expect(tables.account).toEqual([expect.objectContaining({ userId: 'user-1', providerId: PROVIDER_ID })]);
      expect(tables.session).toEqual([expect.objectContaining({ userId: 'user-1' })]);
    });

    it.each([
      ['false', { [ENTRA_EMAIL_VERIFIED_CLAIM]: false }],
      ['missing', { [ENTRA_EMAIL_VERIFIED_CLAIM]: undefined }],
    ])('refuses to link that account when the claim is %s', async (_, changedClaims) => {
      const { recording, tables, finish } = await signInWith(ENTRA, 'id-token', { changedClaims, user: [existingUser()] });

      expect((await finish(recording.callback)).searchParams.get('error')).toBe('account not linked');
      expect(tables.account).toEqual([]);
      expect(tables.session).toEqual([]);
    });
  });

  it.each(PROVIDERS)('$name: forwards the error of a refused sign-in', async ({ name }) => {
    const { recording, tables, finish } = await signInWith(name, 'userinfo');

    expect((await finish(recording.errorCallback)).searchParams.get('error')).toBe(recording.errorCallback['error']);
    expect(tables.session).toEqual([]);
  });

  it.each(PROVIDERS)('$name: creates no second session from a code that was used', async ({ name }) => {
    const { recording, tables, finish } = await signInWith(name, 'userinfo');
    await finish(recording.callback);

    expect((await finish(recording.callback)).searchParams.get('error')).toBe('invalid_provider');
    expect(tables.session).toHaveLength(1);
  });

  it.each(PROVIDERS)('$name: the recording names only example or public hosts and people', ({ name }) => {
    const text = readFileSync(new URL(`${name}.json`, CORPUS), 'utf8');
    const hosts = [...text.matchAll(/https?:\/\/([^/"?]+)/g)].map(([, host]) => host);
    const emails = text.match(/[\w.+-]+@[\w.-]+/g) ?? [];

    expect(hosts.filter((host) => host && ![...PUBLIC_HOSTS, ...EXAMPLE_HOSTS].includes(host))).toEqual([]);
    expect(emails.filter((email) => ![EMAIL, 'ada@example-tenant.onmicrosoft.com'].includes(email))).toEqual([]);
  });
});
