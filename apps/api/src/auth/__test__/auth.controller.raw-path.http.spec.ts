// Proves: a request reaches the auth library only on the exact path that the controller matched.
// Setup: the real AuthController and better-auth/node on a listening server; node:http sends each path as written.
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { IncomingHttpHeaders, IncomingMessage, Server } from 'node:http';
import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const nodeAdapter = vi.hoisted(() => ({ built: 0 }));
vi.mock('better-auth/node', async (importOriginal) => {
  const actual = await importOriginal<typeof import('better-auth/node')>();
  return {
    ...actual,
    toNodeHandler: (...args: Parameters<typeof actual.toNodeHandler>) => {
      nodeAdapter.built += 1;
      return actual.toNodeHandler(...args);
    },
  };
});

import { AuthController } from '../auth.controller';
import { passthroughSsoEgressProvider } from './passthrough-sso-egress';

const AUTH = '/api/v1/auth';

const FAMILIES = [
  { family: 'sso', method: 'GET', route: 'sso/providers' },
  { family: 'sso', method: 'POST', route: 'sso/register' },
  { family: 'organization', method: 'GET', route: 'organization/list' },
  { family: 'api-key', method: 'GET', route: 'api-key/list' },
];

const REWRITTEN_FORMS: Record<string, (route: string) => string> = {
  'a parent segment inside the route': (route) => `${AUTH}/${route.replace('/', '/x/../')}`,
  'an encoded parent segment inside the route': (route) => `${AUTH}/${route.replace('/', '/x/%2e%2e/')}`,
  'an upper-case encoded parent segment': (route) => `${AUTH}/${route.replace('/', '/x/%2E%2E/')}`,
  'a half-encoded parent segment (dot first)': (route) => `${AUTH}/${route.replace('/', '/x/.%2e/')}`,
  'a half-encoded parent segment (dot last)': (route) => `${AUTH}/${route.replace('/', '/x/%2e./')}`,
  'a parent segment before the route': (route) => `${AUTH}/x/../${route}`,
  'a current segment inside the route': (route) => `${AUTH}/${route.replace('/', '/./')}`,
  'an encoded current segment inside the route': (route) => `${AUTH}/${route.replace('/', '/%2e/')}`,
  'a current segment before the route': (route) => `${AUTH}/./${route}`,
  'a backslash inside the route': (route) => `${AUTH}/${route.replace('/', '\\')}`,
  'backslash parent segments inside the route': (route) => `${AUTH}/${route.replace('/', '/x\\..\\')}`,
};

const LITERAL_FORMS: Record<string, (route: string) => string> = {
  'an encoded slash inside the route': (route) => `${AUTH}/${route.replace('/', '%2f')}`,
  'an encoded backslash inside the route': (route) => `${AUTH}/${route.replace('/', '%5C')}`,
  'a double slash inside the route': (route) => `${AUTH}/${route.replace('/', '//')}`,
};

const HANDLER_ROUTES = [
  { method: 'GET', route: 'get-session' },
  { method: 'POST', route: 'request-password-reset' },
];

interface RawResponse {
  status: number;
  body: string;
  elapsedMs: number;
}

describe('AuthController raw request paths (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let port: number;
  const libraryHandler = vi.fn<(webRequest: Request) => Promise<Response>>();
  const receivedUrls: string[] = [];
  const receivedHeaders: IncomingHttpHeaders[] = [];

  function send(method: string, path: string, headers: Record<string, string> = {}): Promise<RawResponse> {
    const startedAt = performance.now();
    return new Promise((resolve, reject) => {
      const outgoing = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (incoming) => {
        let body = '';
        incoming.setEncoding('utf8');
        incoming.on('data', (chunk: string) => (body += chunk));
        incoming.on('end', () =>
          resolve({ status: incoming.statusCode ?? 0, body, elapsedMs: performance.now() - startedAt }),
        );
      });
      outgoing.on('error', reject);
      outgoing.end();
    });
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: 'AUTH_CLIENT', useValue: { handler: libraryHandler } }, passthroughSsoEgressProvider],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
    server.on('request', (incoming: IncomingMessage) => {
      receivedUrls.push(incoming.url ?? '');
      receivedHeaders.push(incoming.headers);
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('the test server has no port');
    port = address.port;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    libraryHandler.mockReset();
    libraryHandler.mockImplementation(() => Promise.resolve(new Response('{}', { status: 200 })));
    receivedUrls.length = 0;
    receivedHeaders.length = 0;
    nodeAdapter.built = 0;
  });

  describe.each(FAMILIES)('$method $route', ({ method, route }) => {
    it('answers the plain path with the 403 of the block', async () => {
      const response = await send(method, `${AUTH}/${route}`);

      expect(response.status).toBe(403);
      expect(libraryHandler).not.toHaveBeenCalled();
    });

    it.each(Object.entries({ ...REWRITTEN_FORMS, ...LITERAL_FORMS }))(
      'refuses %s before any handler runs',
      async (_name, form) => {
        const rawPath = form(route);

        const response = await send(method, rawPath);

        expect(receivedUrls).toEqual([rawPath]);
        expect(response.status).toBe(404);
        expect(response.body).not.toContain(route);
        expect(nodeAdapter.built).toBe(0);
        expect(libraryHandler).not.toHaveBeenCalled();
      },
    );
  });

  it('passes an allowed route in normal form to the library', async () => {
    const response = await send('POST', `${AUTH}/sign-in/email?callbackURL=https%3A%2F%2Fa.b%2F..%2Fc`);

    expect(response.status).toBe(200);
    expect(libraryHandler).toHaveBeenCalledTimes(1);
    expect(new URL(libraryHandler.mock.calls[0][0].url).pathname).toBe(`${AUTH}/sign-in/email`);
  });

  it('refuses an allowed route in a form that the library would rewrite', async () => {
    const response = await send('POST', `${AUTH}/x/../sign-in/email`);

    expect(receivedUrls).toEqual([`${AUTH}/x/../sign-in/email`]);
    expect(response.status).toBe(404);
    expect(libraryHandler).not.toHaveBeenCalled();
  });

  describe('a library URL that a request header moves to another path', () => {
    const NORMAL_PATH = `${AUTH}/get-session`;
    const RESET_PATH = `${AUTH}/request-password-reset`;
    const libraryPathnames = () => libraryHandler.mock.calls.map(([webRequest]) => new URL(webRequest.url).pathname);

    it.each(FAMILIES)('refuses a Host header that names $route', async ({ method, route }) => {
      const response = await send(method, NORMAL_PATH, { host: `localhost${AUTH}/${route}?x=` });

      expect(receivedUrls).toEqual([NORMAL_PATH]);
      expect(response.status).toBe(404);
      expect(libraryHandler).not.toHaveBeenCalled();
    });

    it.each(FAMILIES)('keeps the path when an X-Forwarded-Proto header names $route', async ({ method, route }) => {
      const response = await send(method, NORMAL_PATH, { 'x-forwarded-proto': `http://localhost${AUTH}/${route}?` });

      expect(receivedUrls).toEqual([NORMAL_PATH]);
      expect(response.status).toBe(200);
      expect(libraryPathnames()).toEqual([NORMAL_PATH]);
    });

    it('refuses a Host header that names request-password-reset on a route with no floor', async () => {
      const response = await send('POST', NORMAL_PATH, { host: `localhost${AUTH}/request-password-reset?x=` });

      expect(response.status).toBe(404);
      expect(libraryHandler).not.toHaveBeenCalled();
    });

    it('refuses a Host header that moves request-password-reset to another route', async () => {
      const response = await send('POST', RESET_PATH, { host: `localhost${AUTH}/sign-in/email?x=` });

      expect(receivedUrls).toEqual([RESET_PATH]);
      expect(response.status).toBe(404);
      expect(libraryHandler).not.toHaveBeenCalled();
    });

    it('keeps the path and the floor when an X-Forwarded-Proto header names another route', async () => {
      const response = await send('POST', RESET_PATH, {
        'x-forwarded-proto': `http://localhost${AUTH}/sign-in/email?`,
      });

      expect(libraryPathnames()).toEqual([RESET_PATH]);
      expect(response.elapsedMs).toBeGreaterThanOrEqual(490);
    });

    describe.each(HANDLER_ROUTES)('$method $route', ({ method, route }) => {
      it('refuses a Host header with a userinfo part, which no request URL can be built from', async () => {
        const headers = { host: 'user:pass@localhost' };
        const response = await send(method, `${AUTH}/${route}`, headers);

        expect(receivedHeaders).toEqual([expect.objectContaining(headers)]);
        expect(response.status).toBe(400);
        expect(response.body).toBe('');
        expect(libraryHandler).not.toHaveBeenCalled();
      });

      it('takes the first value of an X-Forwarded-Proto list', async () => {
        await send(method, `${AUTH}/${route}`, { host: 'hub.example', 'x-forwarded-proto': 'https, http' });

        expect(libraryHandler.mock.calls[0][0].url).toBe(`https://hub.example${AUTH}/${route}`);
      });
    });

    it('keeps a failure of the library itself a server error', async () => {
      libraryHandler.mockRejectedValue(new TypeError('the library failed'));

      const response = await send('GET', NORMAL_PATH);

      expect(libraryHandler).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(500);
      expect(JSON.parse(response.body)).toMatchObject({ statusCode: 500 });
    });

    it('passes a forwarded request whose headers keep the path', async () => {
      const response = await send('GET', NORMAL_PATH, { host: 'hub.example:8443', 'x-forwarded-proto': 'https' });

      expect(response.status).toBe(200);
      expect(new URL(libraryHandler.mock.calls[0][0].url).href).toBe(`https://hub.example:8443${NORMAL_PATH}`);
    });
  });

  describe('the response-time floor of request-password-reset', () => {
    it('holds the answer of the plain path for the floor', async () => {
      const response = await send('POST', `${AUTH}/request-password-reset`);

      expect(response.status).toBe(200);
      expect(libraryHandler).toHaveBeenCalledTimes(1);
      expect(response.elapsedMs).toBeGreaterThanOrEqual(490);
    });

    it.each([
      `${AUTH}/x/../request-password-reset`,
      `${AUTH}/x/%2e%2e/request-password-reset`,
      `${AUTH}/./request-password-reset`,
      `${AUTH}/x\\..\\request-password-reset`,
    ])('never gives %s to the library without the floor', async (rawPath) => {
      const response = await send('POST', rawPath);

      expect(receivedUrls).toEqual([rawPath]);
      expect(response.status).toBe(404);
      expect(libraryHandler).not.toHaveBeenCalled();
    });
  });
});
