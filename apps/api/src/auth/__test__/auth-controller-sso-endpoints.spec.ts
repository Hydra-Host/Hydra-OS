import { ForbiddenException, INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { AuthClient } from '@repo/auth';
import type { Request, Response } from 'express';
import type { Server } from 'http';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const reachedCatchAll: string[] = [];
vi.mock('better-auth/node', () => ({
  toNodeHandler: () => (req: Request, res: Response) => {
    reachedCatchAll.push(req.url ?? '');
    res.statusCode = 200;
    res.end();
    return Promise.resolve();
  },
}));

import { AuthController } from '../auth.controller';
import { passthroughSsoEgress, passthroughSsoEgressProvider } from './passthrough-sso-egress';

const BLOCKED_PATHS = [
  '/api/v1/auth/sso/register',
  '/api/v1/auth/sso/providers',
  '/api/v1/auth/sso/get-provider',
  '/api/v1/auth/sso/update-provider',
  '/api/v1/auth/sso/delete-provider',
  '/api/v1/auth/sso/request-domain-verification',
  '/api/v1/auth/sso/verify-domain',
];

const PROTOCOL_PATHS = [
  '/api/v1/auth/sign-in/sso',
  '/api/v1/auth/sso/callback/some-provider',
  '/api/v1/auth/sso/saml2/callback/some-provider',
  '/api/v1/auth/sso/saml2/sp/metadata',
  '/api/v1/auth/sso/saml2/sp/acs/some-provider',
];

const SHARED_CALLBACK_PATH = '/api/v1/auth/sso/callback';

describe('AuthController built-in sso management block', () => {
  const controller = new AuthController({} as AuthClient, passthroughSsoEgress);

  it('throws ForbiddenException pointing at the boss sso-provider API', () => {
    expect(() => controller.blockBuiltInSsoManagementEndpoints()).toThrow(ForbiddenException);
    expect(() => controller.blockBuiltInSsoManagementEndpoints()).toThrow(/\/organizations\/sso-provider/);
  });
});

describe('AuthController sso route ordering (HTTP)', () => {
  let app: INestApplication;
  let server: Server;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AuthController],
      providers: [{ provide: 'AUTH_CLIENT', useValue: {} }, passthroughSsoEgressProvider],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    reachedCatchAll.length = 0;
  });

  it.each(BLOCKED_PATHS)('rejects POST %s with 403 before the catch-all', async (path) => {
    const response = await request(server).post(path).expect(403);
    expect(response.body.message).toContain('/organizations/sso-provider');
    expect(reachedCatchAll).toHaveLength(0);
  });

  it('rejects every HTTP method on the registration endpoint', async () => {
    await request(server).get('/api/v1/auth/sso/register').expect(403);
    await request(server).put('/api/v1/auth/sso/register').expect(403);
    await request(server).delete('/api/v1/auth/sso/register').expect(403);
    expect(reachedCatchAll).toHaveLength(0);
  });

  it.each(PROTOCOL_PATHS)('lets %s fall through to the better-auth handler', async (path) => {
    await request(server).post(path).expect(200);
    expect(reachedCatchAll).toEqual([path]);
  });

  it('lets the oidc callback GET fall through to the better-auth handler', async () => {
    await request(server).get('/api/v1/auth/sso/callback/some-provider?code=abc').expect(200);
    expect(reachedCatchAll).toEqual(['/api/v1/auth/sso/callback/some-provider?code=abc']);
  });

  it('lets the shared oidc callback GET fall through to the better-auth handler', async () => {
    await request(server).get(`${SHARED_CALLBACK_PATH}?code=abc&state=xyz`).expect(200);
    expect(reachedCatchAll).toEqual([`${SHARED_CALLBACK_PATH}?code=abc&state=xyz`]);
  });
});
