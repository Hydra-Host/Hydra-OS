// Proves that the guarded fetch connects only to the addresses it checked, follows no redirect and holds its limits.
// Setup: plain http servers on loopback ports, a fake resolver, and a policy that treats 127.0.0.1 as the one public address.
import type { LookupAddress } from 'node:dns';
import { createServer, type IncomingMessage, type RequestListener } from 'node:http';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EgressPolicy } from '../egress-policy';
import {
  createGuardedFetch,
  type GuardedFetchError,
  type GuardedFetchLimits,
  type GuardedFetchRequestRules,
} from '../guarded-fetch';
import {
  closeServers,
  DISCOVERY as discovery,
  HOST,
  listenOnLoopback,
  LOOPBACK,
  loopbackPolicy,
  refusalOf,
} from './guarded-fetch-test-kit';

const PRIVATE: LookupAddress = { address: '10.0.0.1', family: 4 };
const signIn: GuardedFetchRequestRules = { requireJson: false, forwardAuthorization: true };
const LIMITS: GuardedFetchLimits = { connectTimeoutMs: 300, totalTimeoutMs: 600, maxResponseBytes: 1024 };

async function listen(handler: RequestListener): Promise<{ port: number; requests: IncomingMessage[] }> {
  const requests: IncomingMessage[] = [];
  const port = await listenOnLoopback(
    createServer((req, res) => {
      requests.push(req);
      handler(req, res);
    }),
  );
  return { port, requests };
}

const policyFor = (port: number, overrides: Partial<EgressPolicy> = {}): EgressPolicy =>
  loopbackPolicy(port, { allowHttp: true, ...overrides });

const json = (body: unknown): RequestListener => {
  return (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
};

const fetchFrom = (port: number) =>
  createGuardedFetch({ policy: policyFor(port), limits: LIMITS, resolve: () => Promise.resolve([LOOPBACK]) })(
    discovery,
    `http://${HOST}:${port}/`,
  );

const reasonOf = async (attempt: Promise<unknown>): Promise<string> => (await refusalOf(attempt)).reason;

afterEach(closeServers);

describe('createGuardedFetch', () => {
  it('connects to the address that it checked and keeps the hostname in the Host header', async () => {
    const { port, requests } = await listen(json({ issuer: 'ok' }));
    const resolve = vi.fn().mockResolvedValue([LOOPBACK]);
    const guarded = createGuardedFetch({ policy: policyFor(port), limits: LIMITS, resolve });

    const response = await guarded(discovery, `http://${HOST}:${port}/.well-known/openid-configuration?x=1`);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ issuer: 'ok' });
    expect(resolve).toHaveBeenCalledTimes(1);
    expect(resolve).toHaveBeenCalledWith(HOST);
    expect(requests[0]?.headers.host).toBe(`${HOST}:${port}`);
    expect(requests[0]?.url).toBe('/.well-known/openid-configuration?x=1');
  });

  it('refuses a host when any of its addresses is not public, and opens no connection', async () => {
    const { port, requests } = await listen(json({}));
    const resolve = vi.fn().mockResolvedValue([LOOPBACK, PRIVATE]);
    const guarded = createGuardedFetch({ policy: policyFor(port), limits: LIMITS, resolve });

    expect(await reasonOf(guarded(discovery, `http://${HOST}:${port}/`))).toBe('address');
    expect(requests).toHaveLength(0);
  });

  it.each([
    ['an IPv4-mapped loopback address', { address: '::ffff:127.0.0.2', family: 6 }],
    ['a link-local metadata address', { address: '169.254.169.254', family: 4 }],
    ['a mesh address', { address: '100.110.71.38', family: 4 }],
    ['a unique local address', { address: 'fd00:ec2::254', family: 6 }],
  ])('refuses a host that resolves to %s', async (_label, address) => {
    const { port, requests } = await listen(json({}));
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.resolve([address]),
    });

    expect(await reasonOf(guarded(discovery, `http://${HOST}:${port}/`))).toBe('address');
    expect(requests).toHaveLength(0);
  });

  it('resolves one time for each request, so a second answer that turns private is refused', async () => {
    const { port, requests } = await listen(json({}));
    const resolve = vi.fn().mockResolvedValueOnce([LOOPBACK]).mockResolvedValue([PRIVATE]);
    const guarded = createGuardedFetch({ policy: policyFor(port), limits: LIMITS, resolve });

    await expect(guarded(discovery, `http://${HOST}:${port}/first`)).resolves.toMatchObject({ status: 200 });
    expect(resolve).toHaveBeenCalledTimes(1);

    expect(await reasonOf(guarded(discovery, `http://${HOST}:${port}/second`))).toBe('address');
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(requests.map((req) => req.url)).toEqual(['/first']);
  });

  it('refuses a redirect and never requests its target', async () => {
    const target = await listen(json({ secret: true }));
    const { port } = await listen((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${target.port}/latest/meta-data/` });
      res.end();
    });
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.resolve([LOOPBACK]),
    });

    expect(await reasonOf(guarded(discovery, `http://${HOST}:${port}/redirect-to`, { redirect: 'follow' }))).toBe(
      'redirect',
    );
    expect(target.requests).toHaveLength(0);
  });

  it('hands a redirect to the caller when the rules ask for it, and requests no target', async () => {
    const target = await listen(json({ secret: true }));
    const { port } = await listen((_req, res) => {
      res.writeHead(307, { location: `http://${HOST}:${target.port}/blob`, 'content-length': '5' });
      res.end('moved');
    });
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.resolve([LOOPBACK]),
    });

    const response = await guarded({ ...signIn, returnRedirects: true }, `http://${HOST}:${port}/blob`);

    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(`http://${HOST}:${target.port}/blob`);
    await expect(response.text()).resolves.toBe('');
    expect(target.requests).toHaveLength(0);
  });

  it('still checks the address of a request whose rules return redirects', async () => {
    const { port } = await listen(json({}));
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.resolve([PRIVATE]),
    });

    expect(await reasonOf(guarded({ ...signIn, returnRedirects: true }, `http://${HOST}:${port}/blob`))).toBe(
      'address',
    );
  });

  it('refuses a URL that the policy refuses before it resolves the host', async () => {
    const { port } = await listen(json({}));
    const resolve = vi.fn().mockResolvedValue([LOOPBACK]);
    const guarded = createGuardedFetch({ policy: policyFor(port), limits: LIMITS, resolve });

    expect(await reasonOf(guarded(discovery, `http://127.0.0.1:${port}/`))).toBe('ip-literal');
    expect(await reasonOf(guarded(discovery, `http://${HOST}:${port + 1}/`))).toBe('port');
    expect(await reasonOf(guarded(discovery, `http://good.example@${HOST}:${port}/`))).toBe('credentials-in-url');
    expect(await reasonOf(guarded(discovery, new URL(`ftp://${HOST}:${port}/`)))).toBe('scheme');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('refuses a host that does not resolve', async () => {
    const { port } = await listen(json({}));
    const failing = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.reject(new Error('getaddrinfo ENOTFOUND idp.example.test')),
    });
    const empty = createGuardedFetch({ policy: policyFor(port), limits: LIMITS, resolve: () => Promise.resolve([]) });

    expect(await reasonOf(failing(discovery, `http://${HOST}:${port}/`))).toBe('dns');
    expect(await reasonOf(empty(discovery, `http://${HOST}:${port}/`))).toBe('dns');
  });

  it('refuses a body larger than the limit, declared or streamed', async () => {
    const declared = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(LIMITS.maxResponseBytes + 1) });
      res.end('x'.repeat(LIMITS.maxResponseBytes + 1));
    });
    const streamed = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('x'.repeat(LIMITS.maxResponseBytes));
      res.end('x');
    });
    expect(await reasonOf(fetchFrom(declared.port))).toBe('too-large');
    expect(await reasonOf(fetchFrom(streamed.port))).toBe('too-large');
  });

  it.each([
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ] as const)('decodes a %s body and refuses one that decodes past the limit', async (encoding, compress) => {
    const small = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding });
      res.end(compress(JSON.stringify({ keys: [] })));
    });
    const bomb = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': encoding });
      res.end(compress('0'.repeat(LIMITS.maxResponseBytes * 50)));
    });

    await expect((await fetchFrom(small.port)).json()).resolves.toEqual({ keys: [] });
    expect(await reasonOf(fetchFrom(bomb.port))).toBe('content-encoding');
  });

  it('reads an identity body as it is and refuses an encoding that it does not know', async () => {
    const identity = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'identity' });
      res.end(JSON.stringify({ keys: [] }));
    });
    const unknown = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'zstd' });
      res.end('{}');
    });

    await expect((await fetchFrom(identity.port)).json()).resolves.toEqual({ keys: [] });
    expect(await reasonOf(fetchFrom(unknown.port))).toBe('content-encoding');
  });

  it.each([
    ['application/json', 'allowed'],
    ['application/json; charset=utf-8', 'allowed'],
    ['Application/JWK-Set+JSON', 'allowed'],
    ['text/plain; x=json', 'content-type'],
    ['text/json', 'content-type'],
    ['application/jsonp', 'content-type'],
  ])('reads the media type %s of a required JSON response as %s', async (contentType, expected) => {
    const { port } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': contentType });
      res.end('{}');
    });

    const outcome = await fetchFrom(port).then(
      () => 'allowed',
      (error: unknown) => (error as GuardedFetchError).reason,
    );

    expect(outcome).toBe(expected);
  });

  it('refuses the request when the address check itself fails, with no wait for a timeout', async () => {
    const { port, requests } = await listen(json({}));
    const guarded = createGuardedFetch({
      policy: policyFor(port, {
        isDeniedAddress: () => {
          throw new Error('filter failed');
        },
      }),
      limits: LIMITS,
      resolve: () => Promise.resolve([LOOPBACK]),
    });
    const started = Date.now();

    expect(await reasonOf(guarded(discovery, `http://${HOST}:${port}/`))).toBe('address');
    expect(Date.now() - started).toBeLessThan(LIMITS.connectTimeoutMs);
    expect(requests).toHaveLength(0);
  });

  it('gives up when the host does not resolve or connect in the connect time', async () => {
    const { port } = await listen(json({}));
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => new Promise<LookupAddress[]>(() => undefined),
    });
    const started = Date.now();

    expect(await reasonOf(guarded(discovery, `http://${HOST}:${port}/`))).toBe('connect-timeout');
    expect(Date.now() - started).toBeLessThan(LIMITS.totalTimeoutMs);
  });

  it('gives up when the response does not end in the total time', async () => {
    const silent = await listen(() => undefined);
    const slowBody = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{');
    });
    expect(await reasonOf(fetchFrom(silent.port))).toBe('timeout');
    expect(await reasonOf(fetchFrom(slowBody.port))).toBe('timeout');
  });

  it('stops when the caller aborts', async () => {
    const { port } = await listen(() => undefined);
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.resolve([LOOPBACK]),
    });

    expect(await reasonOf(guarded(signIn, `http://${HOST}:${port}/`, { signal: AbortSignal.timeout(50) }))).toBe(
      'aborted',
    );
  });

  it('takes JSON only when the caller requires it', async () => {
    const { port } = await listen((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html></html>');
    });
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.resolve([LOOPBACK]),
    });

    expect(await reasonOf(guarded(discovery, `http://${HOST}:${port}/`))).toBe('content-type');
    await expect(guarded(signIn, `http://${HOST}:${port}/`)).resolves.toMatchObject({ status: 200 });
  });

  it('sends no cookie, and an Authorization header only when the caller forwards it', async () => {
    const { port, requests } = await listen(json({}));
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.resolve([LOOPBACK]),
    });
    const headers = { cookie: 'session=abc', authorization: 'Bearer token', accept: 'application/json' };

    await guarded(discovery, `http://${HOST}:${port}/`, { headers });
    await guarded(signIn, `http://${HOST}:${port}/`, { headers });

    expect(requests[0]?.headers).toMatchObject({ accept: 'application/json', 'accept-encoding': 'identity' });
    expect(requests[0]?.headers.cookie).toBeUndefined();
    expect(requests[0]?.headers.authorization).toBeUndefined();
    expect(requests[1]?.headers.cookie).toBeUndefined();
    expect(requests[1]?.headers.authorization).toBe('Bearer token');
  });

  it('sends the form body of a token request', async () => {
    const received: string[] = [];
    const { port } = await listen((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        received.push(`${req.method} ${req.headers['content-type']} ${Buffer.concat(chunks).toString('utf8')}`);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"access_token":"t"}');
      });
    });
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.resolve([LOOPBACK]),
    });

    const response = await guarded(signIn, `http://${HOST}:${port}/token`, {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'authorization_code', code: 'c1' }),
    });

    await expect(response.json()).resolves.toEqual({ access_token: 't' });
    expect(received).toEqual([
      'POST application/x-www-form-urlencoded;charset=UTF-8 grant_type=authorization_code&code=c1',
    ]);
  });

  it('passes an error status through with its body', async () => {
    const { port } = await listen((_req, res) => {
      res.writeHead(404, { 'content-type': 'application/json', 'set-cookie': 'a=b' });
      res.end('{"error":"not_found"}');
    });
    const guarded = createGuardedFetch({
      policy: policyFor(port),
      limits: LIMITS,
      resolve: () => Promise.resolve([LOOPBACK]),
    });

    const response = await guarded(discovery, `http://${HOST}:${port}/`);

    expect(response.status).toBe(404);
    expect(response.headers.get('set-cookie')).toBeNull();
    await expect(response.json()).resolves.toEqual({ error: 'not_found' });
  });

  it('connects to a trusted origin with no address check, and still follows no redirect', async () => {
    const { port } = await listen((req, res) => {
      if (req.url === '/redirect') {
        res.writeHead(301, { location: '/' });
        return res.end();
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    const resolve = vi.fn();
    const guarded = createGuardedFetch({
      policy: policyFor(port, {
        allowHttp: false,
        trustedOrigins: new Set([`http://127.0.0.1:${port}`]),
        isDeniedAddress: () => true,
      }),
      limits: LIMITS,
      resolve,
    });

    await expect(guarded(discovery, `http://127.0.0.1:${port}/`)).resolves.toMatchObject({ status: 200 });
    expect(await reasonOf(guarded(discovery, `http://127.0.0.1:${port}/redirect`))).toBe('redirect');
    expect(resolve).not.toHaveBeenCalled();
  });

  it('gives each failure the same message', async () => {
    const { port } = await listen((_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1/' });
      res.end();
    });
    const withResolver = (resolve: () => Promise<LookupAddress[]>) =>
      createGuardedFetch({ policy: policyFor(port), limits: LIMITS, resolve });
    const attempts = [
      withResolver(() => Promise.resolve([PRIVATE]))(discovery, `http://${HOST}:${port}/`),
      withResolver(() => Promise.reject(new Error('ENOTFOUND')))(discovery, `http://${HOST}:${port}/`),
      withResolver(() => Promise.resolve([LOOPBACK]))(discovery, `http://${HOST}:${port}/`),
      withResolver(() => Promise.resolve([LOOPBACK]))(discovery, `http://${HOST}:${port + 1}/`),
      withResolver(() => Promise.resolve([LOOPBACK]))(discovery, 'http://127.0.0.1:9/'),
    ];

    const messages = await Promise.all(
      attempts.map((attempt) => attempt.catch((error: unknown) => (error as Error).message)),
    );

    expect(new Set(messages)).toEqual(new Set(['The outbound request failed']));
  });
});
