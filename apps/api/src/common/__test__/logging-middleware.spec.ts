import { Test } from '@nestjs/testing';
import { once } from 'events';
import express from 'express';
import type { Server } from 'http';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthType, type IdentityContext } from '../../auth/identity-context';
import { DesignationOperatorPolicy, OPERATOR_POLICY } from '../authz/operator-policy';
import { ContextMiddleware } from '../context/context.middleware';
import { ContextService } from '../context/context.service';
import { HUB_PROBE_USER_AGENT, LoggingMiddleware } from '../logging-middleware';
import { STAFF_HOST } from '../staff-host';

const REMOTE_CLIENT = '203.0.113.9';

function accessFields(line: string): Record<string, unknown> {
  const match = line.match(/ access=(\{.*\})$/);
  if (!match?.[1]) throw new Error(`access suffix missing: ${line}`);
  return JSON.parse(match[1]);
}

function sessionIdentity(): IdentityContext {
  return {
    authType: AuthType.Session,
    role: 'Member',
    organizationId: 'org-1',
    organization: { id: 'org-1' },
    permissions: new Set<string>(),
    session: {
      user: { id: 'user-1', email: 'caller@example.com', firstName: 'First', lastName: 'Last' },
      session: { createdAt: new Date('2026-01-01T00:00:00.000Z') },
    },
  } as unknown as IdentityContext;
}

function apiKeyIdentity(): IdentityContext {
  return {
    authType: AuthType.ApiKey,
    role: 'Admin',
    organizationId: 'org-9',
    organization: { id: 'org-9' },
    permissions: new Set<string>(),
    apiKey: { id: 'ak-1', name: 'ci-bot', referenceId: 'user-key', organizationId: 'org-9' },
    user: { id: 'user-key', email: 'apikey@example.com', firstName: 'Api', lastName: 'Key' },
  } as unknown as IdentityContext;
}

describe('LoggingMiddleware request line', () => {
  const log = vi.fn();
  const servers: Server[] = [];
  let server: Server;
  let contextService: ContextService;
  let logging: LoggingMiddleware;
  let contextMiddleware: ContextMiddleware;

  async function listen(app: express.Express): Promise<Server> {
    const listening = app.listen(0, '127.0.0.1');
    servers.push(listening);
    await once(listening, 'listening');
    return listening;
  }

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((open) => new Promise((resolve) => open.close(resolve))));
  });

  beforeEach(async () => {
    log.mockReset();
    const moduleRef = await Test.createTestingModule({
      providers: [
        LoggingMiddleware,
        ContextMiddleware,
        ContextService,
        { provide: OPERATOR_POLICY, useClass: DesignationOperatorPolicy },
        { provide: STAFF_HOST, useValue: null },
        { provide: `LoggerService${LoggingMiddleware.name}`, useValue: { log } },
      ],
    }).compile();
    logging = moduleRef.get(LoggingMiddleware);
    contextService = moduleRef.get(ContextService);
    contextMiddleware = moduleRef.get(ContextMiddleware);

    const app = express();
    app.set('trust proxy', true);
    // AppModule mounts ContextMiddleware ahead of logging, so anonymous requests run with a live store
    app.use((req, res, next) => contextMiddleware.use(req, res, next));
    app.use((req, res, next) => logging.use(req, res, next));
    app.use((_req, res) => {
      res.status(200).send('OK');
    });
    server = await listen(app);
  });

  it('logs a request from a remote client', async () => {
    await request(server).get('/api/v1/servers').set('X-Forwarded-For', REMOTE_CLIENT).set('User-Agent', 'curl/8');

    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('GET /api/v1/servers 200'));
  });

  it('logs /healthcheck from a remote client that is no known prober', async () => {
    await request(server).get('/healthcheck').set('X-Forwarded-For', REMOTE_CLIENT).set('User-Agent', 'curl/8');

    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
  });

  it.each(['Nomad/1.9.3', 'Azure Traffic Manager Endpoint Monitor', HUB_PROBE_USER_AGENT])(
    'skips /healthcheck from the prober %s',
    async (userAgent) => {
      await request(server).get('/healthcheck').set('X-Forwarded-For', REMOTE_CLIENT).set('User-Agent', userAgent);
      await request(server).get('/api/v1/marker').set('X-Forwarded-For', REMOTE_CLIENT);

      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
      expect(log).toHaveBeenCalledWith(expect.stringContaining('/api/v1/marker'));
    },
  );

  it.each(['Nomad/1.9.3', 'Go-http-client/1.1', 'curl/8'])(
    'skips /healthcheck/ready from a remote client with the user agent %s',
    async (userAgent) => {
      await request(server)
        .get('/healthcheck/ready')
        .set('X-Forwarded-For', REMOTE_CLIENT)
        .set('User-Agent', userAgent);
      await request(server).get('/api/v1/marker').set('X-Forwarded-For', REMOTE_CLIENT);

      await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
      expect(log).toHaveBeenCalledWith(expect.stringContaining('/api/v1/marker'));
    },
  );

  it('skips a probe path that carries a query string', async () => {
    await request(server).get('/healthcheck/ready?source=lb').set('X-Forwarded-For', REMOTE_CLIENT);
    await request(server)
      .get('/healthcheck?source=lb')
      .set('X-Forwarded-For', REMOTE_CLIENT)
      .set('User-Agent', 'Nomad/1');
    await request(server).get('/api/v1/marker').set('X-Forwarded-For', REMOTE_CLIENT);

    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('/api/v1/marker'));
  });

  it('logs a path that only starts with a probe path', async () => {
    await request(server).get('/healthcheck/ready/deep').set('X-Forwarded-For', REMOTE_CLIENT);

    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(log).toHaveBeenCalledWith(expect.stringContaining('/healthcheck/ready/deep'));
  });

  it('logs an anonymous request that has no visitor headers', async () => {
    await request(server)
      .get('/api/v1/inventory')
      .set('User-Agent', 'Mozilla/5.0')
      .set('Cookie', 'session=super-secret')
      .set('Authorization', 'Bearer secret-token')
      .set('X-Forwarded-For', REMOTE_CLIENT);

    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    const line = String(log.mock.calls[0]?.[0]);
    expect(line).toContain('GET /api/v1/inventory 200');
    expect(accessFields(line)).toEqual({});
    expect(line).not.toContain('super-secret');
    expect(line).not.toContain('secret-token');
  });

  it('logs the user id when the request already has an identity', async () => {
    const app = express();
    app.use((req, res, next) => contextMiddleware.use(req, res, next));
    app.use((req, res, next) => logging.use(req, res, next));
    app.use((_req, res) => {
      contextService.identity = sessionIdentity();
      res.status(200).send('OK');
    });

    await request(await listen(app)).get('/api/v1/inventory').set('User-Agent', 'Mozilla/5.0');

    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    const line = String(log.mock.calls[0]?.[0]);
    expect(accessFields(line)).toEqual({
      userId: 'user-1',
      organizationId: 'org-1',
      authType: 'session',
    });
    expect(line).not.toContain('caller@example.com');
  });

  it('logs the api key user id and not the key', async () => {
    const app = express();
    app.use((req, res, next) => contextMiddleware.use(req, res, next));
    app.use((req, res, next) => logging.use(req, res, next));
    app.use((_req, res) => {
      contextService.identity = apiKeyIdentity();
      res.status(200).send('OK');
    });

    await request(await listen(app)).get('/api/v1/inventory');

    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    const line = String(log.mock.calls[0]?.[0]);
    expect(accessFields(line)).toEqual({
      userId: 'user-key',
      organizationId: 'org-9',
      authType: 'api-key',
    });
    expect(line).not.toContain('ak-1');
    expect(line).not.toContain('apikey@example.com');
  });

  it('logs the Cloudflare bot score when the header is present', async () => {
    await request(server)
      .get('/api/v1/inventory')
      .set('CF-Connecting-IP', '203.0.113.50')
      .set('CF-Bot-Score', '17')
      .set('CF-Verified-Bot', 'false');

    await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(1));
    expect(accessFields(String(log.mock.calls[0]?.[0]))).toEqual({
      cfConnectingIp: '203.0.113.50',
      cfBotScore: '17',
      cfVerifiedBot: 'false',
    });
  });
});
