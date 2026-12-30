import type { Server } from 'node:http';
import { SecretResponse } from '@hydrahost/plugin-sdk/nest';
import type { INestApplication } from '@nestjs/common';
import { Controller, Get } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { initContract } from '@ts-rest/core';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { SecretResponseInterceptor } from '../secret-response.interceptor';

@Controller()
class ProbeController {
  @Get('secret')
  @SecretResponse()
  secret() {
    return { value: 'plaintext' };
  }

  @Get('plain')
  plain() {
    return { value: 'plaintext' };
  }
}

const c = initContract();
const probeContract = c.router({
  tsSecret: { method: 'GET', path: '/ts-secret', responses: { 200: z.object({ value: z.string() }) } },
  tsPlain: { method: 'GET', path: '/ts-plain', responses: { 200: z.object({ value: z.string() }) } },
});

@Controller()
class TsRestProbeController {
  @TsRestHandler(probeContract.tsSecret)
  @SecretResponse()
  tsSecret() {
    return tsRestHandler(probeContract.tsSecret, async () => ({ status: 200 as const, body: { value: 'plaintext' } }));
  }

  @TsRestHandler(probeContract.tsPlain)
  tsPlain() {
    return tsRestHandler(probeContract.tsPlain, async () => ({ status: 200 as const, body: { value: 'plaintext' } }));
  }
}

describe('SecretResponseInterceptor', () => {
  let app: INestApplication;
  let server: Server;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController, TsRestProbeController],
      providers: [{ provide: APP_INTERCEPTOR, useClass: SecretResponseInterceptor }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
  });

  it('sends a marked body with no ETag and no-store', async () => {
    const response = await request(server).get('/secret');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ value: 'plaintext' });
    expect(response.headers['etag']).toBeUndefined();
    expect(response.headers['cache-control']).toBe('private, no-store, no-cache, must-revalidate');
  });

  it('answers 200 to a conditional request on a marked route', async () => {
    const plain = await request(server).get('/plain');
    const etag = plain.headers['etag'];
    expect(etag).toBeTruthy();

    const response = await request(server).get('/secret').set('If-None-Match', etag);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ value: 'plaintext' });
  });

  it('answers 200 to If-None-Match: * on a marked route', async () => {
    const response = await request(server).get('/secret').set('If-None-Match', '*');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ value: 'plaintext' });
  });

  it('keeps the ETag of a plain route', async () => {
    const response = await request(server).get('/plain');

    expect(response.status).toBe(200);
    expect(response.headers['etag']).toBeTruthy();
  });

  it('answers 304 to a matching conditional request on a plain route', async () => {
    const first = await request(server).get('/plain');
    const response = await request(server).get('/plain').set('If-None-Match', first.headers['etag']);

    expect(response.status).toBe(304);
  });

  it('sends a marked ts-rest body with no ETag and no-store', async () => {
    const response = await request(server).get('/ts-secret');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ value: 'plaintext' });
    expect(response.headers['etag']).toBeUndefined();
    expect(response.headers['cache-control']).toBe('private, no-store, no-cache, must-revalidate');
  });

  it('answers 200 with the body to a conditional request on a marked ts-rest route', async () => {
    const plain = await request(server).get('/ts-plain');
    const etag = plain.headers['etag'];
    expect(etag).toBeTruthy();

    const response = await request(server).get('/ts-secret').set('If-None-Match', etag);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ value: 'plaintext' });
  });

  it('answers 304 to its own ETag on a plain ts-rest route', async () => {
    const first = await request(server).get('/ts-plain');
    const response = await request(server).get('/ts-plain').set('If-None-Match', first.headers['etag']);

    expect(response.status).toBe(304);
  });
});
