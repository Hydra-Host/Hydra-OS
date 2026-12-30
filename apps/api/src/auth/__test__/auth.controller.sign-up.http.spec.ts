// Proves: POST /api/v1/auth/sign-up/email returns better-auth's response unmodified and keys the rate limiter on the peer IP.
// Setup: the real AuthController and better-auth/node over HTTP, with the auth client's handler stubbed.
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { INTERNAL_CLIENT_IP_HEADER } from '@repo/auth';
import type { Server } from 'http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthController } from '../auth.controller';
import { passthroughSsoEgressProvider } from './passthrough-sso-egress';

const SIGN_UP_PATH = '/api/v1/auth/sign-up/email';
const SIGN_UP_BODY = { email: 'ada@example.com', password: 'correct horse battery staple', name: 'Ada Lovelace' };

function jsonResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

describe('AuthController sign-up (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const handler = vi.fn<(webRequest: Request) => Promise<Response>>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: 'AUTH_CLIENT', useValue: { handler } }, passthroughSsoEgressProvider],
    }).compile();
    app = moduleRef.createNestApplication({ bodyParser: false });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    handler.mockReset();
  });

  it("passes better-auth's duplicate-email 422 through unchanged", async () => {
    const body = '{"code":"USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL","message":"User already exists. Use another email."}';
    handler.mockResolvedValue(jsonResponse(422, body));

    const response = await request(server).post(SIGN_UP_PATH).send(SIGN_UP_BODY);

    expect(response.status).toBe(422);
    expect(response.text).toBe(body);
  });

  it('passes a tokenless sign-up response through byte-identical', async () => {
    const body =
      '{"token":null,"user":{"id":"u1","email":"ada@example.com","name":"Ada Lovelace","emailVerified":false}}';
    handler.mockResolvedValue(jsonResponse(200, body));

    const response = await request(server).post(SIGN_UP_PATH).send(SIGN_UP_BODY);

    expect(response.status).toBe(200);
    expect(response.text).toBe(body);
  });

  it('overwrites a client-supplied client-IP header with the peer IP', async () => {
    handler.mockResolvedValue(jsonResponse(200, '{}'));

    await request(server).post(SIGN_UP_PATH).set(INTERNAL_CLIENT_IP_HEADER, '10.0.0.1').send(SIGN_UP_BODY);

    const forwarded = handler.mock.calls[0]?.[0];
    expect(forwarded?.headers.get(INTERNAL_CLIENT_IP_HEADER)).toMatch(/^(::ffff:)?127\.0\.0\.1$|^::1$/);
  });
});
