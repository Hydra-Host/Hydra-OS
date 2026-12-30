import { BadRequestException, INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Prisma } from '@repo/database';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import type { Server } from 'node:http';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GateUnavailableErrorFilter } from '../errors/gate-unavailable-error.filter';
import { HttpExceptionFilter } from '../errors/http-exception.filter';
import { LifecycleGateRejectionFilter } from '../errors/lifecycle-gate-rejection.filter';
import { PrismaKnownRequestExceptionFilter } from '../errors/prisma-known-request-exception.filter';
import { RecordNotFoundExceptionFilter } from '../errors/record-not-found-exception.filter';
import { TenantContextRequiredExceptionFilter } from '../errors/tenant-context-required-exception.filter';
import { SpaStaticModule } from '../spa-static.module';

const INDEX_HTML = '<!doctype html><div id="root"></div><script type="module" src="/assets/app-abc123.js"></script>';
const IMMUTABLE = 'public, max-age=31536000, immutable';

async function createAppWithProductionFilters(dist: string): Promise<INestApplication<Server>> {
  const app = await NestFactory.create<INestApplication<Server>>(SpaStaticModule.forRoot(dist), { logger: false });
  app.use('/api/v1/probe-plain-error', () => {
    throw new Error('internal detail');
  });
  app.use('/api/v1/probe-bad-request', () => {
    throw new BadRequestException('probe rejected');
  });
  app.use('/api/v1/probe-library-4xx', () => {
    throw Object.assign(new Error('library rejected'), { statusCode: 422 });
  });
  app.use('/api/v1/probe-library-5xx', () => {
    throw Object.assign(new Error('internal detail'), { statusCode: 503 });
  });
  app.use('/api/v1/probe-unmapped-prisma', () => {
    throw new Prisma.PrismaClientKnownRequestError('internal detail', { code: 'P2028', clientVersion: 'test' });
  });
  app.use('/assets/probe-plain-error', () => {
    throw new Error('internal detail');
  });
  app.useGlobalFilters(
    new TenantContextRequiredExceptionFilter(),
    new RecordNotFoundExceptionFilter(),
    new PrismaKnownRequestExceptionFilter(),
    new LifecycleGateRejectionFilter(),
    new GateUnavailableErrorFilter(),
    new HttpExceptionFilter(),
  );
  await app.listen(0, '127.0.0.1');
  return app;
}

describe('SpaStaticModule over a built SPA', () => {
  let app: INestApplication<Server>;
  let dist: string;

  beforeAll(async () => {
    dist = mkdtempSync(join(tmpdir(), 'spa-static-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), INDEX_HTML);
    writeFileSync(join(dist, 'assets', 'app-abc123.js'), 'export {};');
    writeFileSync(join(dist, 'theme-init.js'), '(function () {})();');

    app = await createAppWithProductionFilters(dist);
  });

  afterAll(async () => {
    await app.close();
    rmSync(dist, { recursive: true, force: true });
  });

  it('serves a hashed asset as immutable for a year', async () => {
    const res = await request(app.getHttpServer()).get('/assets/app-abc123.js');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(IMMUTABLE);
    expect(res.headers['content-type']).toMatch(/javascript/);
    expect(res.text).toBe('export {};');
  });

  it('keeps an asset immutable on a conditional revalidation', async () => {
    const first = await request(app.getHttpServer()).get('/assets/app-abc123.js');

    const res = await request(app.getHttpServer())
      .get('/assets/app-abc123.js')
      .set('If-None-Match', first.headers['etag']);

    expect(res.status).toBe(304);
    expect(res.headers['cache-control']).toBe(IMMUTABLE);
  });

  it.each(['/assets/app-gone999.js', '/assets/nested/chunk-gone999.css', '/assets/'])(
    'answers a missing asset %s with an uncacheable 404, never index.html',
    async (path) => {
      const res = await request(app.getHttpServer()).get(path);

      expect(res.status).toBe(404);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['content-type']).not.toMatch(/html/);
      expect(res.text).not.toContain('<!doctype html>');
      expect(res.text).not.toContain(dist);
    },
  );

  it('answers HEAD for a missing asset with an uncacheable 404', async () => {
    const res = await request(app.getHttpServer()).head('/assets/app-gone999.js');

    expect(res.status).toBe(404);
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it.each(['/', '/index.html'])('serves index.html at %s with no-cache', async (path) => {
    const res = await request(app.getHttpServer()).get(path);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toBe(INDEX_HTML);
  });

  it('serves index.html for a client-side deep link with no-cache', async () => {
    const res = await request(app.getHttpServer()).get('/servers/123');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toBe(INDEX_HTML);
  });

  it('serves a non-hashed public file with no-cache', async () => {
    const res = await request(app.getHttpServer()).get('/theme-init.js');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.text).toBe('(function () {})();');
  });

  it.each(['/api/v1/nope', '/api', '/API/v1/nope'])(
    'leaves the unknown route %s to the API 404, not index.html',
    async (path) => {
      const res = await request(app.getHttpServer()).get(path);

      expect(res.status).toBe(404);
      expect(res.headers['content-type']).not.toMatch(/html/);
      expect(res.body.message).toBe(`Cannot GET ${path}`);
    },
  );

  it('serves index.html for a client route whose first segment only starts with api', async () => {
    const res = await request(app.getHttpServer()).get('/apix/thing');

    expect(res.status).toBe(200);
    expect(res.text).toBe(INDEX_HTML);
  });

  it('answers HEAD for a client-side deep link as the page, with no-cache', async () => {
    const res = await request(app.getHttpServer()).head('/servers/123');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-cache');
    expect(res.headers['content-type']).toMatch(/text\/html/);
  });

  it('leaves a write to a client route to the API 404', async () => {
    const res = await request(app.getHttpServer()).post('/servers/123');

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Cannot POST /servers/123');
  });

  it('answers a plain error on an API path as a generic 500', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/probe-plain-error');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({ statusCode: 500, message: 'Internal server error' });
  });

  it('answers an HttpException on an API path with its own status and message', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/probe-bad-request');

    expect(res.status).toBe(400);
    expect(res.body.message).toBe('probe rejected');
  });

  it('answers a library error with a 4xx status on an API path with that status', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/probe-library-4xx');

    expect(res.status).toBe(422);
    expect(res.body.message).toBe('library rejected');
  });

  it('answers a library error with a 5xx status on an API path without its message', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/probe-library-5xx');

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('internal detail');
  });

  it('answers an unmapped database error on an API path as a generic JSON 500', async () => {
    const res = await request(app.getHttpServer()).post('/api/v1/probe-unmapped-prisma');

    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(/json/);
    expect(res.body.message).toBe('Internal server error');
    expect(JSON.stringify(res.body)).not.toContain('internal detail');
  });

  it('answers an error on an asset path as a 404', async () => {
    const res = await request(app.getHttpServer()).get('/assets/probe-plain-error');

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Cannot GET /assets/probe-plain-error');
  });

  it('refuses a write to an asset path with an uncacheable 405', async () => {
    const res = await request(app.getHttpServer()).post('/assets/app-abc123.js');

    expect(res.status).toBe(405);
    expect(res.headers['allow']).toBe('GET, HEAD');
    expect(res.headers['cache-control']).toBe('no-store');
  });
});

describe('SpaStaticModule over a build with no index.html', () => {
  let app: INestApplication<Server>;
  let dist: string;

  beforeAll(async () => {
    dist = mkdtempSync(join(tmpdir(), 'spa-static-bare-'));
    mkdirSync(join(dist, 'assets'));

    app = await createAppWithProductionFilters(dist);
  });

  afterAll(async () => {
    await app.close();
    rmSync(dist, { recursive: true, force: true });
  });

  it.each(['/', '/servers/123'])('answers the client route %s with a 404, not a 500', async (path) => {
    const res = await request(app.getHttpServer()).get(path);

    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/json/);
  });

  it('still leaves an unknown /api route to the API 404', async () => {
    const res = await request(app.getHttpServer()).get('/api/v1/nope');

    expect(res.status).toBe(404);
    expect(res.body.message).toBe('Cannot GET /api/v1/nope');
  });
});
