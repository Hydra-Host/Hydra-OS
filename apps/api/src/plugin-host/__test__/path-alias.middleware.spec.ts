// proves the path alias middleware: the rewrite with its three headers and one counted hit, and the 410 from the end instant.
// a bare Nest app runs the middleware, a JSON parser and a last handler that answers with the request it received.
import { request as httpRequest, type Server } from 'node:http';
import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import express, { type Request, type Response } from 'express';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PathAliasTable, type PathAlias, type PathAliasLookup } from '../path-alias-table';
import { applyPathAliases, hubPathAliasDeps, type PathAliasDeps, type PathAliasHit } from '../path-alias.middleware';

const { counterAdd, createCounter } = vi.hoisted(() => ({ counterAdd: vi.fn(), createCounter: vi.fn() }));
vi.mock('@repo/telemetry', () => ({
  getTelemetryMeter: () => ({
    createCounter: (name: string, options?: Record<string, unknown>) => {
      createCounter(name, options);
      return { add: counterAdd };
    },
  }),
}));

const SERVERS = {
  pluginId: 'acme',
  domain: 'servers',
  deprecatedAt: new Date('2026-01-01T00:00:00Z'),
  endsAt: new Date('2027-01-01T00:00:00Z'),
};

const ALIASES: PathAlias[] = [
  { ...SERVERS, method: 'GET', from: '/api/v1/admin/servers/:id/jobs', to: '/api/v1/plugins/acme/servers/:id/jobs' },
  { ...SERVERS, method: 'POST', from: '/api/v1/admin/servers/:id/notes', to: '/api/v1/plugins/acme/servers/:id/notes' },
  {
    pluginId: 'acme',
    domain: 'old',
    method: 'POST',
    from: '/api/v1/admin/old/:id/notes',
    to: '/api/v1/plugins/acme/servers/:id/notes',
    deprecatedAt: new Date('2025-01-01T00:00:00Z'),
    endsAt: new Date('2026-01-01T00:00:00Z'),
  },
];

const DEFAULT_NOW = new Date('2026-06-01T00:00:00Z');

async function serve(
  aliases: PathAliasLookup,
  lastHandler: (req: Request, res: Response) => void,
  deps?: PathAliasDeps,
): Promise<NestExpressApplication> {
  const moduleRef = await Test.createTestingModule({}).compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
  applyPathAliases(app, aliases, deps);
  app.use(express.json());
  app.use(lastHandler);
  await app.listen(0, '127.0.0.1');
  return app;
}

async function rawGet(
  app: NestExpressApplication,
  target: string,
): Promise<{ status: number; body: string; link: string | string[] | undefined }> {
  const server: Server = app.getHttpServer();
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('the test server has no port');
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port: address.port, method: 'GET', path: target }, (res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, link: res.headers.link }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('applyPathAliases', () => {
  let app: NestExpressApplication;
  let now: Date;
  let status: number;
  const recordHit = vi.fn<(hit: PathAliasHit) => void>();
  const logger = { log: vi.fn() };
  const lastHandler = vi.fn((req: Request, res: Response) => {
    res.status(status).json({
      url: req.url,
      originalUrl: req.originalUrl,
      method: req.method,
      apiKey: req.headers['x-api-key'],
      body: req.body,
    });
  });

  beforeAll(async () => {
    const table = new PathAliasTable();
    table.load(ALIASES);
    app = await serve(table, lastHandler, { now: () => now, recordHit, logger });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    now = DEFAULT_NOW;
    status = 200;
    recordHit.mockClear();
    logger.log.mockClear();
    lastHandler.mockClear();
  });

  it('rewrites the url and keeps the original url, the method, the api key header and the body', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/admin/servers/42/notes')
      .set('x-api-key', 'k1')
      .send({ text: 'hi' });

    expect(response.body).toEqual({
      url: '/api/v1/plugins/acme/servers/42/notes',
      originalUrl: '/api/v1/admin/servers/42/notes',
      method: 'POST',
      apiKey: 'k1',
      body: { text: 'hi' },
    });
  });

  it('keeps the query string, also behind a trailing slash', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/admin/servers/42/jobs/?page=2&q=a%20b');

    expect(response.body.url).toBe('/api/v1/plugins/acme/servers/42/jobs?page=2&q=a%20b');
    expect(response.body.originalUrl).toBe('/api/v1/admin/servers/42/jobs/?page=2&q=a%20b');
  });

  it('sets Deprecation, Sunset and Link before the end date', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/admin/servers/42/jobs');

    expect(response.headers.deprecation).toBe('@1767225600');
    expect(response.headers.sunset).toBe('Fri, 01 Jan 2027 00:00:00 GMT');
    expect(response.headers.link).toBe('</api/v1/plugins/acme/servers/42/jobs>; rel="successor-version"');
  });

  it('percent-encodes in Link each character of a caller segment that would end the target or add a link value', async () => {
    const response = await rawGet(app, '/api/v1/admin/servers/x>;rel="next",<y/jobs');

    expect(response.link).toBe(
      '</api/v1/plugins/acme/servers/x%3E%3Brel=%22next%22%2C%3Cy/jobs>; rel="successor-version"',
    );
    expect(JSON.parse(response.body).url).toBe('/api/v1/plugins/acme/servers/x>;rel="next",<y/jobs');
  });

  it('keeps in Link a segment that the caller already percent-encoded', async () => {
    const response = await rawGet(app, '/api/v1/admin/servers/a%2Fb%3E/jobs');

    expect(response.link).toBe('</api/v1/plugins/acme/servers/a%2Fb%3E/jobs>; rel="successor-version"');
  });

  it('rewrites one millisecond before the end instant', async () => {
    now = new Date('2026-12-31T23:59:59.999Z');
    status = 202;

    const response = await request(app.getHttpServer()).get('/api/v1/admin/servers/42/jobs');

    expect(response.status).toBe(202);
    expect(response.body.url).toBe('/api/v1/plugins/acme/servers/42/jobs');
  });

  it('answers 410 at the end instant and calls no later handler', async () => {
    now = new Date('2027-01-01T00:00:00.000Z');

    const response = await request(app.getHttpServer()).get('/api/v1/admin/servers/42/jobs');

    expect(response.status).toBe(410);
    expect(response.body).toEqual({
      statusCode: 410,
      error: 'Gone',
      message: 'GET /api/v1/admin/servers/:id/jobs ended on 2027-01-01. Use GET /api/v1/plugins/acme/servers/:id/jobs.',
    });
    expect(lastHandler).not.toHaveBeenCalled();
  });

  it('answers 410 after the end instant with route patterns only and no alias header', async () => {
    const response = await request(app.getHttpServer())
      .post('/api/v1/admin/old/secret-42/notes?token=abc')
      .send({ text: 'hi' });

    expect(response.status).toBe(410);
    expect(response.body).toEqual({
      statusCode: 410,
      error: 'Gone',
      message: 'POST /api/v1/admin/old/:id/notes ended on 2026-01-01. Use POST /api/v1/plugins/acme/servers/:id/notes.',
    });
    expect(response.text).not.toContain('secret-42');
    expect(response.text).not.toContain('abc');
    expect(response.headers.link).toBeUndefined();
    expect(response.headers.sunset).toBeUndefined();
    expect(lastHandler).not.toHaveBeenCalled();
  });

  it('logs one line for a 410 with the method, the path, the pattern and the end day, and no other value of the call', async () => {
    await request(app.getHttpServer())
      .post('/api/v1/admin/old/secret-42/notes?token=abc')
      .set('x-api-key', 'k1')
      .send({ text: 'hi' });

    expect(logger.log.mock.calls).toEqual([
      ['path alias gone POST /api/v1/admin/old/secret-42/notes from=/api/v1/admin/old/:id/notes ended=2026-01-01'],
    ]);
  });

  it('logs no line for a call that it rewrites', async () => {
    await request(app.getHttpServer()).get('/api/v1/admin/servers/42/jobs');

    expect(logger.log).not.toHaveBeenCalled();
  });

  it('records one hit with the final status', async () => {
    status = 403;

    await request(app.getHttpServer()).get('/api/v1/admin/servers/42/jobs');

    expect(recordHit.mock.calls).toEqual([
      [{ pluginId: 'acme', domain: 'servers', method: 'GET', from: '/api/v1/admin/servers/:id/jobs', status: 403 }],
    ]);
  });

  it('records one hit with the status 410 for an ended entry', async () => {
    await request(app.getHttpServer()).post('/api/v1/admin/old/42/notes').send({});

    expect(recordHit.mock.calls).toEqual([
      [{ pluginId: 'acme', domain: 'old', method: 'POST', from: '/api/v1/admin/old/:id/notes', status: 410 }],
    ]);
  });

  it('passes a request that no entry fits, with no header and no hit', async () => {
    const response = await request(app.getHttpServer()).get('/api/v1/zones');

    expect(response.body.url).toBe('/api/v1/zones');
    expect(response.headers.deprecation).toBeUndefined();
    expect(recordHit).not.toHaveBeenCalled();
  });

  it.each(['head', 'options', 'put'] as const)('does not rewrite %s for a GET entry', async (method) => {
    const response = await request(app.getHttpServer())[method]('/api/v1/admin/servers/42/jobs');

    expect(lastHandler.mock.calls[0][0].url).toBe('/api/v1/admin/servers/42/jobs');
    expect(response.headers.sunset).toBeUndefined();
    expect(recordHit).not.toHaveBeenCalled();
  });

  it.each(['/api/v1/admin/servers/../servers/42/jobs', '/api/v1/admin/servers/./42/jobs', '/api/v1/admin//servers/42/jobs'])(
    'does not rewrite or normalize the request path %s',
    async (path) => {
      const response = await rawGet(app, path);

      expect(JSON.parse(response.body).url).toBe(path);
      expect(recordHit).not.toHaveBeenCalled();
    },
  );

  it('does not rewrite a request target in absolute form', async () => {
    const target = 'http://hub.example/api/v1/admin/servers/42/jobs';

    const response = await rawGet(app, target);

    expect(JSON.parse(response.body).url).toBe(target);
    expect(recordHit).not.toHaveBeenCalled();
  });
});

describe('hubPathAliasDeps', () => {
  beforeEach(() => {
    counterAdd.mockClear();
    createCounter.mockClear();
  });

  it('counts a hit on hydraos.path_alias.hits', () => {
    hubPathAliasDeps().recordHit({
      pluginId: 'acme',
      domain: 'servers',
      method: 'GET',
      from: '/api/v1/admin/servers/:id/jobs',
      status: 200,
    });

    expect(createCounter).toHaveBeenCalledWith('hydraos.path_alias.hits', { description: expect.any(String) });
    expect(counterAdd.mock.calls).toEqual([
      [1, { plugin: 'acme', domain: 'servers', method: 'GET', route: '/api/v1/admin/servers/:id/jobs', status: 200 }],
    ]);
  });

  it('writes its log lines with the Nest logger', () => {
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);

    hubPathAliasDeps().logger.log('path alias gone');

    expect(log.mock.calls).toEqual([['path alias gone']]);
    log.mockRestore();
  });

  it('reads the clock of the host', () => {
    const before = Date.now();

    const now = hubPathAliasDeps().now().getTime();

    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });

  it('is the default of applyPathAliases', async () => {
    const table = new PathAliasTable();
    table.load([{ ...ALIASES[0], endsAt: new Date('2999-01-01T00:00:00Z') }]);
    const app = await serve(table, (_req, res) => {
      res.status(204).end();
    });

    try {
      await request(app.getHttpServer()).get('/api/v1/admin/servers/42/jobs');
    } finally {
      await app.close();
    }

    expect(counterAdd.mock.calls).toEqual([
      [1, { plugin: 'acme', domain: 'servers', method: 'GET', route: '/api/v1/admin/servers/:id/jobs', status: 204 }],
    ]);
  });
});
