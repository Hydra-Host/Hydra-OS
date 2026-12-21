import { generateKeyPairSync, randomUUID, sign as signWithPrivateKey, type KeyObject } from 'node:crypto';
import { vi } from 'vitest';

// A reusable fake OIDC IdP: one config object per provider's quirks, no new server code.
// Stubs global `fetch`, the same interception point `sso-fake-database.ts`'s `stubIdp` uses.

export type Claims = Record<string, unknown>;

export interface DiscoveryOverrides {
  issuer?: string;
  authorization_endpoint?: string;
  token_endpoint?: string;
  /** `null` removes the field entirely, so a registered provider ends up with no `userInfoEndpoint` and better-auth falls back to verifying the signed ID token via `/jwks` instead. */
  userinfo_endpoint?: string | null;
  jwks_uri?: string | null;
  scopes_supported?: string[];
  claims_supported?: string[];
  [key: string]: unknown;
}

export interface FakeOidcProviderConfig {
  /** Generic placeholder base URL for this fake IdP, e.g. "https://mock-idp.example.com". Never a real domain. */
  issuer: string;
  /** Scopes this IdP accepts at `/authorize`; anything else gets redirected back with `error=invalid_scope`, mirroring real providers (Google/Cognito reject `offline_access`). Default: openid, email, profile. */
  acceptedScopes?: string[];
  /** Raw overrides merged onto the generated discovery document -- a placeholder multi-tenant issuer (Entra), a mismatched issuer (Keycloak), or extra vendor fields. */
  discovery?: DiscoveryOverrides;
  /** Makes the discovery endpoint itself fail with a given status/body, to exercise the discovery error codes. */
  discoveryResponse?: { status: number; body?: unknown };
  /** Claims signed into the ID token for a given authorization code (or a static object). Merged over a minimal default (`sub`, `email`, `email_verified`, `name`). */
  claims?: Claims | ((code: string) => Claims);
  /** What `/userinfo` returns, independent of the ID token's claims (e.g. a provider that omits profile claims from userinfo -- Zitadel-style -- unless a separate endpoint is hit). `null` makes `/userinfo` 404, forcing the ID-token + `/jwks` verification path. Defaults to the same claims as the ID token. */
  userinfo?: Claims | ((accessToken: string) => Claims) | null;
}

export interface FakeOidcProvider {
  readonly issuer: string;
  readonly discoveryEndpoint: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly userInfoEndpoint: string;
  readonly jwksEndpoint: string;
  /** Answers one request to this provider's own endpoints (others throw), with no stub of the global `fetch`. */
  handle(request: Request): Promise<Response>;
  /** Stubs global `fetch` to serve this provider's own endpoints (others throw). Returns the restore function. */
  install(): () => void;
}

const DEFAULT_ACCEPTED_SCOPES = ['openid', 'email', 'profile'];

const DEFAULT_CLAIMS: Claims = {
  sub: 'fake-subject-1',
  email: 'user@mock-idp.example.com',
  email_verified: true,
  name: 'Fake User',
};

const KID = 'fake-oidc-signing-key';

interface KeyMaterial {
  privateKey: KeyObject;
  publicJwk: Record<string, unknown>;
}

const createKeyMaterial = (): KeyMaterial => {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  return { privateKey, publicJwk: { ...jwk, kid: KID, alg: 'RS256', use: 'sig' } };
};

const base64url = (input: Buffer | string): string => Buffer.from(input).toString('base64url');

const signJwt = (payload: Record<string, unknown>, privateKey: KeyObject): string => {
  const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: KID }));
  const body = base64url(JSON.stringify(payload));
  const signingInput = `${header}.${body}`;
  const signature = signWithPrivateKey('RSA-SHA256', Buffer.from(signingInput), privateKey);
  return `${signingInput}.${base64url(signature)}`;
};

const extractClientId = (request: Request, body: URLSearchParams): string => {
  const auth = request.headers.get('authorization');
  if (auth?.startsWith('Basic ')) {
    return Buffer.from(auth.slice('Basic '.length), 'base64').toString('utf8').split(':')[0] ?? '';
  }
  return body.get('client_id') ?? '';
};

export function createFakeOidcProvider(config: FakeOidcProviderConfig): FakeOidcProvider {
  const issuer = config.issuer.replace(/\/+$/, '');
  // Appends after the issuer's own path, matching @better-auth/sso's `computeDiscoveryUrl`
  // (plain concatenation, not RFC 8414's before-path insertion) -- so a path-segment issuer works.
  const discoveryEndpoint = `${issuer}/.well-known/openid-configuration`;
  const authorizationEndpoint = `${issuer}/authorize`;
  const tokenEndpoint = `${issuer}/token`;
  const userInfoEndpoint = `${issuer}/userinfo`;
  const jwksEndpoint = `${issuer}/jwks`;
  // Routing matches these pathnames rather than hardcoded root paths, so it works under a prefix.
  const discoveryPathname = new URL(discoveryEndpoint).pathname;
  const authorizationPathname = new URL(authorizationEndpoint).pathname;
  const tokenPathname = new URL(tokenEndpoint).pathname;
  const userInfoPathname = new URL(userInfoEndpoint).pathname;
  const jwksPathname = new URL(jwksEndpoint).pathname;

  const acceptedScopes = new Set(config.acceptedScopes ?? DEFAULT_ACCEPTED_SCOPES);
  const codeClaims = new Map<string, Claims>();
  const tokenClaims = new Map<string, Claims>();
  let keyMaterial: KeyMaterial | null = null;
  const getKeyMaterial = (): KeyMaterial => {
    keyMaterial ??= createKeyMaterial();
    return keyMaterial;
  };

  const claimsForCode = (code: string): Claims => {
    const provided = typeof config.claims === 'function' ? config.claims(code) : config.claims;
    return { ...DEFAULT_CLAIMS, ...provided };
  };

  const discoveryDocument = (): Record<string, unknown> => {
    const doc: Record<string, unknown> = {
      issuer,
      authorization_endpoint: authorizationEndpoint,
      token_endpoint: tokenEndpoint,
      userinfo_endpoint: userInfoEndpoint,
      jwks_uri: jwksEndpoint,
      response_types_supported: ['code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      scopes_supported: [...acceptedScopes],
      claims_supported: ['sub', 'email', 'email_verified', 'name'],
      ...config.discovery,
    };
    for (const key of Object.keys(doc)) {
      if (doc[key] === null) delete doc[key];
    }
    return doc;
  };

  const handleDiscovery = (): Response => {
    if (config.discoveryResponse) {
      return Response.json(config.discoveryResponse.body ?? discoveryDocument(), {
        status: config.discoveryResponse.status,
      });
    }
    return Response.json(discoveryDocument());
  };

  const handleAuthorize = (url: URL): Response => {
    const redirectUri = url.searchParams.get('redirect_uri');
    if (!redirectUri) return new Response('missing redirect_uri', { status: 400 });
    const state = url.searchParams.get('state');
    const requested = (url.searchParams.get('scope') ?? '').split(' ').filter(Boolean);
    const rejected = requested.filter((scope) => !acceptedScopes.has(scope));

    const redirect = new URL(redirectUri);
    if (state) redirect.searchParams.set('state', state);
    if (rejected.length > 0) {
      redirect.searchParams.set('error', 'invalid_scope');
      redirect.searchParams.set('error_description', `scope not supported by this provider: ${rejected.join(' ')}`);
      return Response.redirect(redirect.toString(), 302);
    }

    const code = `fake-code-${randomUUID()}`;
    codeClaims.set(code, claimsForCode(code));
    redirect.searchParams.set('code', code);
    return Response.redirect(redirect.toString(), 302);
  };

  const handleToken = async (request: Request): Promise<Response> => {
    const body = new URLSearchParams(await request.text());
    const code = body.get('code') ?? '';
    const claims = codeClaims.get(code);
    if (!claims) return Response.json({ error: 'invalid_grant' }, { status: 400 });

    const clientId = extractClientId(request, body);
    const accessToken = `fake-access-token-${randomUUID()}`;
    tokenClaims.set(accessToken, claims);

    const now = Math.floor(Date.now() / 1000);
    const idToken = signJwt({ iss: issuer, aud: clientId, iat: now, exp: now + 3600, ...claims }, getKeyMaterial().privateKey);

    return Response.json({
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: 3600,
      id_token: idToken,
      scope: [...acceptedScopes].join(' '),
    });
  };

  const handleUserinfo = (request: Request): Response => {
    const accessToken = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
    const claims = tokenClaims.get(accessToken);
    if (!claims) return Response.json({ error: 'invalid_token' }, { status: 401 });
    if (config.userinfo === null) return Response.json({ error: 'not_found' }, { status: 404 });
    const override = typeof config.userinfo === 'function' ? config.userinfo(accessToken) : config.userinfo;
    return Response.json(override ?? claims);
  };

  const handleJwks = (): Response => Response.json({ keys: [getKeyMaterial().publicJwk] });

  const handle = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.origin !== new URL(issuer).origin) {
      throw new Error(`fake oidc provider (${issuer}): unexpected outbound request to ${url}`);
    }
    if (url.pathname === discoveryPathname) return handleDiscovery();
    if (url.pathname === authorizationPathname) return handleAuthorize(url);
    if (url.pathname === tokenPathname) return handleToken(request);
    if (url.pathname === userInfoPathname) return handleUserinfo(request);
    if (url.pathname === jwksPathname) return handleJwks();
    throw new Error(`fake oidc provider (${issuer}): unhandled path ${url.pathname}`);
  };

  const install = (): (() => void) => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request, init?: RequestInit) =>
        handle(input instanceof Request ? input : new Request(input, init)),
      ),
    );
    return () => vi.unstubAllGlobals();
  };

  return {
    issuer,
    discoveryEndpoint,
    authorizationEndpoint,
    tokenEndpoint,
    userInfoEndpoint,
    jwksEndpoint,
    handle,
    install,
  };
}

/** Installs the provider for the duration of `fn`, always restoring `fetch` after, even on throw. */
export async function withFakeOidcProvider<T>(
  config: FakeOidcProviderConfig,
  fn: (provider: FakeOidcProvider) => Promise<T>,
): Promise<T> {
  const provider = createFakeOidcProvider(config);
  const restore = provider.install();
  try {
    return await fn(provider);
  } finally {
    restore();
  }
}
