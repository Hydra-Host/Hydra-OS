import { IS_PUBLIC_KEY } from '@hydrahost/plugin-sdk';
import { INestApplication, Module } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import type { Server } from 'node:http';
import { tmpdir } from 'os';
import { join } from 'path';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppController } from '../app.controller';
import { HUB_READINESS_DATABASE, HubReadinessService } from '../common/hub-readiness.service';
import { SpaStaticModule } from '../common/spa-static.module';

const INDEX_HTML = '<!doctype html><div id="root"></div>';

describe('GET /healthcheck/ready beside the SPA static fallback', () => {
  const queryRaw = vi.fn();
  const warn = vi.fn();
  let app: INestApplication<Server>;
  let dist: string;

  beforeAll(async () => {
    dist = mkdtempSync(join(tmpdir(), 'hub-readiness-'));
    mkdirSync(join(dist, 'assets'));
    writeFileSync(join(dist, 'index.html'), INDEX_HTML);

    @Module({
      imports: [SpaStaticModule.forRoot(dist)],
      controllers: [AppController],
      providers: [
        HubReadinessService,
        { provide: HUB_READINESS_DATABASE, useValue: { $queryRaw: queryRaw, $disconnect: vi.fn() } },
        { provide: `LoggerService${HubReadinessService.name}`, useValue: { warn, log: vi.fn() } },
      ],
    })
    class HubWithStaticFallbackModule {}

    app = await NestFactory.create<INestApplication<Server>>(HubWithStaticFallbackModule, { logger: false });
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
    rmSync(dist, { recursive: true, force: true });
  });

  beforeEach(() => {
    queryRaw.mockReset();
    warn.mockReset();
  });

  it('serves index.html for a path that no handler owns', async () => {
    const res = await request(app.getHttpServer()).get('/healthcheck/unknown');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toBe(INDEX_HTML);
  });

  it('answers 200 with JSON from the handler when the database answers', async () => {
    queryRaw.mockResolvedValue([{ '?column?': 1 }]);

    const res = await request(app.getHttpServer()).get('/healthcheck/ready');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({ status: 'ok' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it('answers 503 with JSON that holds no driver text when the database does not answer', async () => {
    queryRaw.mockRejectedValue(new Error('password authentication failed for user "hub"'));

    const res = await request(app.getHttpServer()).get('/healthcheck/ready');

    expect(res.status).toBe(503);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    expect(res.body).toEqual({ status: 'unavailable' });
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.text).not.toContain('password');
    expect(res.text).not.toContain('<!doctype html>');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('is public', () => {
    const handler = Reflect.get(AppController.prototype, 'getReadiness');

    expect(typeof handler).toBe('function');
    expect(new Reflector().get(IS_PUBLIC_KEY, handler)).toBe(true);
  });

  it('keeps GET /healthcheck a plain OK that reads no database', async () => {
    const res = await request(app.getHttpServer()).get('/healthcheck');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/html/);
    expect(res.text).toBe('OK');
    expect(queryRaw).not.toHaveBeenCalled();
  });
});
