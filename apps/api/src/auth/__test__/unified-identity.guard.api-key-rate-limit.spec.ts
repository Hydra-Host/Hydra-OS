import { Controller, Get, INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { RbacResolverService } from '@repo/auth/rbac';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { NoStaffPolicy } from 'src/common/authz/staff-policy';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import type { Server } from 'http';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthRepository } from '../auth.repo';
import { UnifiedIdentityGuard } from '../unified-identity.guard';

@Controller('probe')
class ProbeController {
  @Get()
  probe() {
    return { ok: true };
  }
}

describe('UnifiedIdentityGuard api key rate limit answer', () => {
  let app: INestApplication;
  let server: Server;
  const verifyApiKey = vi.fn();

  beforeEach(async () => {
    verifyApiKey.mockReset();
    const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), verbose: vi.fn() };
    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [
        UnifiedIdentityGuard,
        Reflector,
        { provide: 'AUTH_CLIENT', useValue: { handler: vi.fn(), api: { verifyApiKey, getSession: vi.fn() } } },
        { provide: AuthRepository, useValue: {} },
        { provide: PrismaClient, useValue: {} },
        { provide: ContextService, useValue: {} },
        { provide: RbacResolverService, useValue: {} },
        {
          provide: OperatorAudienceService,
          useValue: new OperatorAudienceService(new DesignationOperatorPolicy(), new NoStaffPolicy()),
        },
        { provide: ConfigService, useValue: { get: vi.fn() } },
        { provide: `LoggerService${UnifiedIdentityGuard.name}`, useValue: logger },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    app.useGlobalGuards(moduleRef.get(UnifiedIdentityGuard));
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  });

  afterEach(async () => {
    await app.close();
  });

  function rateLimited(details?: unknown) {
    verifyApiKey.mockResolvedValue({
      valid: false,
      key: null,
      error: { code: 'RATE_LIMITED', message: 'Rate limit exceeded.', ...(details === undefined ? {} : { details }) },
    });
  }

  it('sends the seconds until the key is usable again in both headers and the body', async () => {
    rateLimited({ tryAgainIn: 41200 });

    const res = await request(server).get('/probe').set('x-api-key', 'brk_test_key');

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('42');
    expect(res.headers['x-retry-after']).toBe('42');
    expect(res.body).toMatchObject({ statusCode: 429, error: 'Rate limit exceeded', retryAfter: 42 });
  });

  it('answers at least one second when less than a second is left', async () => {
    rateLimited({ tryAgainIn: 0 });

    const res = await request(server).get('/probe').set('x-api-key', 'brk_test_key');

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.headers['x-retry-after']).toBe('1');
    expect(res.body.retryAfter).toBe(1);
  });

  it.each([
    ['no details', undefined],
    ['a null details value', null],
    ['details without the retry time', { other: 1 }],
    ['a retry time that is not a number', { tryAgainIn: '41200' }],
  ])('keeps the plain 429 without a retry hint for %s', async (_name, details) => {
    rateLimited(details);

    const res = await request(server).get('/probe').set('x-api-key', 'brk_test_key');

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.headers['x-retry-after']).toBeUndefined();
    expect(res.body).not.toHaveProperty('retryAfter');
    expect(res.body.message).toBe('Too many requests, please try again later.');
  });

  it('does not add a retry hint to a refusal for an invalid key', async () => {
    verifyApiKey.mockResolvedValue({
      valid: false,
      key: null,
      error: { code: 'INVALID_API_KEY', message: 'Invalid API key.', details: { tryAgainIn: 5000 } },
    });

    const res = await request(server).get('/probe').set('x-api-key', 'brk_test_key');

    expect(res.status).toBe(401);
    expect(res.headers['retry-after']).toBeUndefined();
  });
});
