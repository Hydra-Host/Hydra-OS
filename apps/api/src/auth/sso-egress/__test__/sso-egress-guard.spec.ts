// Proves that the guard routes each fetch of the SSO plugin through the checked fetch, and no other fetch of the hub.
// Setup: the real discovery of the plugin against plain http servers on loopback ports; the global fetch is a stub.
import { DiscoveryError, sso } from '@better-auth/sso';
import { createGuardedSsoOidcDiscovery } from '@repo/sso';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import type { LookupAddress } from 'node:dns';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EgressPolicy } from '../../../common/egress/egress-policy';
import { createGuardedFetch, GuardedFetchError, type GuardedFetch } from '../../../common/egress/guarded-fetch';
import { createFakeOidcProvider } from '../../../../../../packages/auth/src/__test__/fixtures/fake-oidc-provider';
import {
  createSsoEgressGuard,
  isSsoIdentityProviderRoute,
  outsideSsoEgressScope,
  resolveSsoEgressPolicy,
} from '../sso-egress-guard';
import { SsoEgressUnavailableError } from '../sso-egress-unavailable.error';

const HOST = 'idp.example.test';
const LOOPBACK: LookupAddress = { address: '127.0.0.1', family: 4 };

const unguardedFetch = vi.fn<typeof fetch>();
vi.stubGlobal('fetch', unguardedFetch);

const servers: Server[] = [];
const hits: string[] = [];

async function listen(handler: (port: number) => RequestListener): Promise<number> {
  const server = createServer((req, res) => {
    hits.push(req.url ?? '');
    handler((server.address() as AddressInfo).port)(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return (server.address() as AddressInfo).port;
}

const policyFor = (port: number): EgressPolicy => ({
  allowAll: false,
  allowHttp: true,
  trustedOrigins: new Set(),
  allowedPorts: new Set([port]),
  isDeniedAddress: (address) => address !== '127.0.0.1',
});

const discoveryDocument = (issuer: string, overrides: Record<string, string> = {}) => ({
  issuer,
  authorization_endpoint: `${issuer}/auth`,
  token_endpoint: `${issuer}/token`,
  jwks_uri: `${issuer}/keys`,
  userinfo_endpoint: `${issuer}/userinfo`,
  ...overrides,
});

function guardFor(port: number, resolve: () => Promise<LookupAddress[]> = () => Promise.resolve([LOOPBACK])) {
  const policy = policyFor(port);
  const logger = { warn: vi.fn<(message: string) => void>(), error: vi.fn<(message: string) => void>() };
  const guard = createSsoEgressGuard({
    policy,
    logger,
    describeActor: () => 'org=org-1 user=user-1',
    fetch: createGuardedFetch({ policy, resolve }),
  });
  return { guard, logger, discover: createGuardedSsoOidcDiscovery(guard) };
}

beforeEach(() => {
  unguardedFetch.mockReset();
  hits.length = 0;
});

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe('createSsoEgressGuard', () => {
  it('sends a fetch inside run through the checked fetch and each other fetch to the global one', async () => {
    const checked = vi.fn().mockResolvedValue(new Response('{}'));
    const guard = createSsoEgressGuard({
      policy: resolveSsoEgressPolicy({}, { trustedOrigins: [], allowAll: false }),
      logger: { warn: vi.fn(), error: vi.fn() },
      fetch: checked,
    });
    unguardedFetch.mockResolvedValue(new Response('outside'));

    await guard.run('sign-in', async () => {
      await Promise.resolve();
      await fetch('https://idp.example.com/token', { method: 'POST' });
    });
    await fetch('https://internal.example.com/health');

    expect(checked).toHaveBeenCalledTimes(1);
    expect(checked).toHaveBeenCalledWith(
      { requireJson: false, forwardAuthorization: true },
      'https://idp.example.com/token',
      { method: 'POST' },
    );
    expect(unguardedFetch).toHaveBeenCalledTimes(1);
    expect(unguardedFetch).toHaveBeenCalledWith('https://internal.example.com/health', undefined);
  });

  it('sends the fetch of a hub callback to the global one, and the next fetch of the action to the checked one', async () => {
    const checked = vi.fn().mockResolvedValue(new Response('{}'));
    const guard = createSsoEgressGuard({
      policy: resolveSsoEgressPolicy({}, { trustedOrigins: [], allowAll: false }),
      logger: { warn: vi.fn(), error: vi.fn() },
      fetch: checked,
    });
    unguardedFetch.mockResolvedValue(new Response('outside'));
    const provision = outsideSsoEgressScope(async (userId: string) => {
      await Promise.resolve();
      await fetch(`https://internal.example.com/members/${userId}`);
      return 'provisioned';
    });

    const result = await guard.run('sign-in', async () => {
      const provisioned = await provision('u1');
      await fetch('https://idp.example.com/userinfo');
      return provisioned;
    });

    expect(result).toBe('provisioned');
    expect(unguardedFetch.mock.calls.map(([url]) => url)).toEqual(['https://internal.example.com/members/u1']);
    expect(checked.mock.calls.map(([, url]) => url)).toEqual(['https://idp.example.com/userinfo']);
  });

  it('logs a refusal with the reason, the actor and the origin of the target only, then rethrows it', async () => {
    const logger = { warn: vi.fn<(message: string) => void>(), error: vi.fn<(message: string) => void>() };
    const guard = createSsoEgressGuard({
      policy: resolveSsoEgressPolicy({}, { trustedOrigins: [], allowAll: false }),
      logger,
      describeActor: () => 'org=org-1 user=user-1',
      fetch: () => Promise.reject(new GuardedFetchError('address', 'the host resolves to 10.0.0.1')),
    });

    await expect(
      guard.run('discovery', () => fetch('https://user:secret@idp.example.com/realms/a?token=b')),
    ).rejects.toBeInstanceOf(GuardedFetchError);

    expect(logger.warn.mock.calls).toEqual([
      [
        'SSO outbound request refused purpose=discovery target="https://idp.example.com" reason=address detail="the host resolves to 10.0.0.1" org=org-1 user=user-1',
      ],
    ]);
    expect(unguardedFetch).not.toHaveBeenCalled();
  });

  it('answers the URL rules and logs a refused URL', () => {
    const logger = { warn: vi.fn<(message: string) => void>(), error: vi.fn<(message: string) => void>() };
    const guard = createSsoEgressGuard({
      policy: resolveSsoEgressPolicy({}, { trustedOrigins: [], allowAll: false }),
      logger,
    });

    expect(guard.allowsUrl('https://idp.example.com/.well-known/openid-configuration')).toBe(true);
    expect(guard.allowsUrl('https://169.254.169.254/latest/meta-data/')).toBe(false);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('reason=ip-literal');
  });
});

describe('overlapping scopes and the real sign-in', () => {
  const stubGuard = (checked: GuardedFetch) =>
    createSsoEgressGuard({
      policy: resolveSsoEgressPolicy({}, { trustedOrigins: [], allowAll: false }),
      logger: { warn: vi.fn(), error: vi.fn() },
      fetch: checked,
    });

  it('keeps two overlapping scopes apart, and a fetch outside both on the global fetch', async () => {
    const first = vi.fn<GuardedFetch>(() => Promise.resolve(new Response('{}')));
    const second = vi.fn<GuardedFetch>(() => Promise.resolve(new Response('{}')));
    unguardedFetch.mockImplementation(() => Promise.resolve(new Response('outside')));
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });

    const runFirst = stubGuard(first).run('sign-in', async () => {
      await gate;
      await fetch('https://a.example/token');
    });
    const runSecond = stubGuard(second).run('discovery', async () => {
      await fetch('https://b.example/keys');
      open();
    });
    await fetch('https://hub.example/health');
    await Promise.all([runFirst, runSecond]);

    expect(first.mock.calls.map(([, url]) => url)).toEqual(['https://a.example/token']);
    expect(second.mock.calls.map(([, url]) => url)).toEqual(['https://b.example/keys']);
    expect(first.mock.calls[0]?.[0]).toEqual({ requireJson: false, forwardAuthorization: true });
    expect(second.mock.calls[0]?.[0]).toEqual({ requireJson: true, forwardAuthorization: false });
    expect(unguardedFetch.mock.calls.map(([url]) => url)).toEqual(['https://hub.example/health']);
  });

  it('sends a sign-in request with its Authorization header and form body through the real guarded fetch', async () => {
    const received: string[] = [];
    const port = await listen(() => (req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push(`${req.method} ${req.headers.authorization} ${Buffer.concat(chunks).toString('utf8')}`);
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('access_token=t');
      });
    });
    const { guard } = guardFor(port);

    const response = await guard.run('sign-in', () =>
      fetch(`http://${HOST}:${port}/token`, {
        method: 'POST',
        headers: { authorization: 'Basic Y2lkOnNlY3JldA==', cookie: 'session=abc' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: 'c1' }),
      }),
    );

    expect(response.status).toBe(200);
    expect(received).toEqual(['POST Basic Y2lkOnNlY3JldA== grant_type=authorization_code&code=c1']);
    expect(unguardedFetch).not.toHaveBeenCalled();
  });

  it('routes the token and JWKS calls of the real plugin callback through the scope, and none past it', async () => {
    const idp = createFakeOidcProvider({ issuer: 'https://idp.corp.test', userinfo: null });
    const checked = vi.fn<GuardedFetch>((_rules, input, init) =>
      idp.handle(input instanceof Request ? input : new Request(input, init)),
    );
    const guard = stubGuard(checked);
    const auth = betterAuth({
      baseURL: 'http://localhost:3000',
      secret: 'x'.repeat(40),
      database: memoryAdapter({ user: [], session: [], account: [], ssoProvider: [], verification: [] }),
      plugins: [sso({ trustEmailVerified: true, redirectURI: '/sso/callback' })],
      advanced: { disableOriginCheck: true },
      trustedOrigins: ['http://localhost:3000'],
    });
    const context = await auth.$context;
    await context.adapter.create({
      model: 'ssoProvider',
      data: {
        issuer: idp.issuer,
        providerId: 'idp',
        userId: 'owner',
        domain: 'mock-idp.example.com',
        oidcConfig: JSON.stringify({
          issuer: idp.issuer,
          clientId: 'client-1',
          clientSecret: 'secret-1',
          pkce: false,
          skipDiscovery: true,
          authorizationEndpoint: idp.authorizationEndpoint,
          tokenEndpoint: idp.tokenEndpoint,
          jwksEndpoint: idp.jwksEndpoint,
          scopes: ['openid', 'email'],
        }),
      },
    });

    const start = await guard.run('sign-in', () =>
      auth.handler(
        new Request('http://localhost:3000/api/auth/sign-in/sso', {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
          body: JSON.stringify({ providerId: 'idp', callbackURL: 'http://localhost:3000/' }),
        }),
      ),
    );
    const { url: authorizeUrl } = (await start.json()) as { url: string };
    const consent = await idp.handle(new Request(authorizeUrl));
    const cookie = start.headers
      .getSetCookie()
      .map((entry) => entry.split(';')[0])
      .join('; ');
    const callback = await guard.run('sign-in', () =>
      auth.handler(new Request(consent.headers.get('location') ?? '', { headers: { cookie } })),
    );

    expect(callback.status).toBe(302);
    expect(callback.headers.get('location')).toBe('http://localhost:3000/');
    expect(checked.mock.calls.map(([, input]) => String(input instanceof Request ? input.url : input))).toEqual([
      idp.tokenEndpoint,
      idp.jwksEndpoint,
    ]);
    expect(unguardedFetch).not.toHaveBeenCalled();
  });

  it('refuses each scope once other code replaced the scoped fetch, and says so one time at error level', async () => {
    const logger = { warn: vi.fn<(message: string) => void>(), error: vi.fn<(message: string) => void>() };
    const guard = createSsoEgressGuard({
      policy: resolveSsoEgressPolicy({}, { trustedOrigins: [], allowAll: false }),
      logger,
      describeActor: () => 'org=org-1 user=user-1 requestId=req-1',
      fetch: vi.fn<GuardedFetch>(),
    });
    const action = vi.fn(() => Promise.resolve('never'));
    const scoped = globalThis.fetch;
    globalThis.fetch = vi.fn();
    try {
      await expect(guard.run('sign-in', action)).rejects.toBeInstanceOf(SsoEgressUnavailableError);
      await expect(guard.run('discovery', action)).rejects.toMatchObject({ status: 500 });
    } finally {
      globalThis.fetch = scoped;
    }

    expect(action).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0]?.[0]).toContain('is not the global fetch any more');
    expect(logger.warn.mock.calls.map(([line]) => line)).toEqual([
      'SSO outbound scope refused purpose=sign-in reason=guard-replaced org=org-1 user=user-1 requestId=req-1',
      'SSO outbound scope refused purpose=discovery reason=guard-replaced org=org-1 user=user-1 requestId=req-1',
    ]);
    await expect(guard.run('sign-in', () => Promise.resolve('again'))).resolves.toBe('again');

    globalThis.fetch = vi.fn();
    try {
      await expect(guard.run('sign-in', action)).rejects.toBeInstanceOf(SsoEgressUnavailableError);
    } finally {
      globalThis.fetch = scoped;
    }

    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenCalledTimes(3);
    expect(logger.warn.mock.calls[2]?.[0]).toBe(
      'SSO outbound scope refused purpose=sign-in reason=guard-replaced org=org-1 user=user-1 requestId=req-1',
    );
  });
});

describe('createGuardedSsoOidcDiscovery', () => {
  it('reads the discovery document through the checked fetch', async () => {
    const port = await listen((own) => (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(discoveryDocument(`http://${HOST}:${own}`)));
    });
    const issuer = `http://${HOST}:${port}`;

    await expect(guardFor(port).discover(issuer)).resolves.toMatchObject({
      issuer,
      tokenEndpoint: `${issuer}/token`,
      jwksEndpoint: `${issuer}/keys`,
    });
    expect(hits).toEqual(['/.well-known/openid-configuration']);
    expect(unguardedFetch).not.toHaveBeenCalled();
  });

  it('fails when the issuer redirects, and requests nothing else', async () => {
    const port = await listen(() => (_req, res) => {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    const { discover, logger } = guardFor(port);

    await expect(discover(`http://${HOST}:${port}`)).rejects.toBeInstanceOf(DiscoveryError);
    expect(hits).toEqual(['/.well-known/openid-configuration']);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('reason=redirect');
    expect(unguardedFetch).not.toHaveBeenCalled();
  });

  it('fails when the host resolves to a private address, and opens no connection', async () => {
    const port = await listen(() => (_req, res) => res.end('{}'));
    const { discover, logger } = guardFor(port, () => Promise.resolve([{ address: '10.0.0.1', family: 4 }]));

    await expect(discover(`http://${HOST}:${port}`)).rejects.toBeInstanceOf(DiscoveryError);
    expect(hits).toEqual([]);
    expect(logger.warn.mock.calls[0]?.[0]).toContain('reason=address');
  });

  it.each([
    ['an IP literal', (port: number) => `http://127.0.0.1:${port}`],
    ['another port', (port: number) => `http://${HOST}:${port + 1}`],
    ['credentials in the URL', (port: number) => `http://good.example@${HOST}:${port}`],
  ])('fails for an issuer with %s before any request', async (_label, issuerFor) => {
    const port = await listen(() => (_req, res) => res.end('{}'));
    const resolve = vi.fn().mockResolvedValue([LOOPBACK]);

    await expect(guardFor(port, resolve).discover(issuerFor(port))).rejects.toBeInstanceOf(DiscoveryError);
    expect(resolve).not.toHaveBeenCalled();
    expect(hits).toEqual([]);
  });

  it('fails when the document names an endpoint that the URL rules refuse', async () => {
    const port = await listen((own) => (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          discoveryDocument(`http://${HOST}:${own}`, { jwks_uri: 'http://169.254.169.254/latest/meta-data/' }),
        ),
      );
    });

    await expect(guardFor(port).discover(`http://${HOST}:${port}`)).rejects.toMatchObject({
      code: 'discovery_untrusted_origin',
    });
    expect(hits).toEqual(['/.well-known/openid-configuration']);
  });
});

describe('isSsoIdentityProviderRoute', () => {
  it.each([
    'https://hub.example.com/api/v1/auth/sign-in/sso',
    'https://hub.example.com/api/v1/auth/sso/callback?code=c&state=s',
    'https://hub.example.com/api/v1/auth/sso/callback/org-1',
    'https://hub.example.com/api/v1/auth/sso/saml2/sp/acs/org-1',
  ])('holds for %s', (url) => {
    expect(isSsoIdentityProviderRoute(url)).toBe(true);
  });

  it.each([
    'https://hub.example.com/api/v1/auth/sign-in/email',
    'https://hub.example.com/api/v1/auth/sign-up/email?next=/sso/',
    'https://hub.example.com/api/v1/auth/get-session',
  ])('does not hold for %s', (url) => {
    expect(isSsoIdentityProviderRoute(url)).toBe(false);
  });
});
