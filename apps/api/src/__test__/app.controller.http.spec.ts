import { IS_PUBLIC_KEY } from '@hydrahost/plugin-sdk';
import type { INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { API_PREFIX } from '@repo/api-client';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppController } from '../app.controller';
import { HubReadinessService } from '../common/hub-readiness.service';

describe('AppController getHello (HTTP)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AppController],
      providers: [{ provide: HubReadinessService, useValue: {} }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
  });

  afterAll(async () => {
    await app.close();
  });

  it(`answers GET ${API_PREFIX}/ with 200 and a greeting string`, async () => {
    const response = await request(app.getHttpServer()).get(`${API_PREFIX}/`);

    expect(response.status).toBe(200);
    expect(response.text).toBe('Hello World!');
  });

  // The contract declares no 401, so the global identity guard must let unauthenticated callers through.
  it('is public', () => {
    const handler = Reflect.get(AppController.prototype, 'getHello');
    expect(typeof handler).toBe('function');
    expect(new Reflector().get(IS_PUBLIC_KEY, handler)).toBe(true);
  });
});
