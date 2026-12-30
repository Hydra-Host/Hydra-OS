// Proves: the auth routes on which the SSO plugin calls an identity provider run inside the outbound guard, and no other route does.
// Setup: the real AuthController and better-auth/node over HTTP, with the auth client's handler and the guard stubbed.
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Server } from 'http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthController } from '../auth.controller';
import { SSO_EGRESS_GUARD, type SsoEgressGuard } from '../sso-egress/sso-egress-guard';

describe('AuthController SSO outbound guard (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const order: string[] = [];
  const handler = vi.fn<(webRequest: Request) => Promise<Response>>();
  const run = vi.fn<SsoEgressGuard['run']>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [
        { provide: 'AUTH_CLIENT', useValue: { handler } },
        { provide: SSO_EGRESS_GUARD, useValue: { run, allowsUrl: () => true } },
      ],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    order.length = 0;
    handler.mockReset().mockImplementation(() => {
      order.push('handler');
      return Promise.resolve(new Response('{}', { status: 200 }));
    });
    run.mockReset().mockImplementation(async (purpose, action) => {
      order.push(`guard:${purpose}`);
      const result = await action();
      order.push('guard:end');
      return result;
    });
  });

  it.each([
    ['post', '/api/v1/auth/sign-in/sso'],
    ['get', '/api/v1/auth/sso/callback?code=c&state=s'],
    ['get', '/api/v1/auth/sso/callback/org-1?code=c&state=s'],
  ] as const)('runs %s %s inside the guard', async (method, path) => {
    const response = await request(server)[method](path);

    expect(response.status).toBe(200);
    expect(order).toEqual(['guard:sign-in', 'handler', 'guard:end']);
  });

  it.each([
    ['post', '/api/v1/auth/sign-in/email'],
    ['get', '/api/v1/auth/get-session'],
  ] as const)('runs %s %s outside the guard', async (method, path) => {
    const response = await request(server)[method](path);

    expect(response.status).toBe(200);
    expect(order).toEqual(['handler']);
  });
});
