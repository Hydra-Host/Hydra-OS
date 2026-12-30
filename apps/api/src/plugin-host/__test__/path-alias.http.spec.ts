// proves over HTTP that an aliased call reaches the real handler of a fixture plugin behind the two global guards of
// the hub, which decide as on its new path, and that the context, the access log and the audit keep the old path.
import type { PluginPathAlias, PluginRoutePolicy } from '@hydrahost/plugin-sdk';
import { PublicRoute } from '@hydrahost/plugin-sdk/nest';
import {
  type CanActivate,
  Controller,
  type ExecutionContext,
  Global,
  Injectable,
  type MiddlewareConsumer,
  Module,
  type NestModule,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { API_PREFIX } from '@repo/api-client';
import { RbacResolverService } from '@repo/auth/rbac';
import { RequestSource } from '@repo/database';
import { initContract } from '@ts-rest/core';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import type { Server } from 'http';
import { AuthRepository } from 'src/auth/auth.repo';
import { UnifiedIdentityGuard } from 'src/auth/unified-identity.guard';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { DesignationOperatorPolicy, OPERATOR_POLICY } from 'src/common/authz/operator-policy';
import { NoStaffPolicy } from 'src/common/authz/staff-policy';
import { ContextMiddleware } from 'src/common/context/context.middleware';
import { ContextService } from 'src/common/context/context.service';
import { LoggingMiddleware } from 'src/common/logging-middleware';
import { STAFF_HOST } from 'src/common/staff-host';
import type { EventLogWrite } from 'src/event-log/event-log.types';
import { PrismaClient } from 'src/prisma/prisma.client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createPluginAudit } from '../host-plugin-audit';
import { buildPathAliases, PathAliasError, PathAliasTable } from '../path-alias-table';
import { applyPathAliases, type PathAliasHit } from '../path-alias.middleware';
import { PluginRouteAudienceGuard } from '../plugin-route-audience.guard';
import { buildPluginRoutes, type PluginRouteReport } from '../plugin-route-policy';
import { PLUGIN_ROUTE_TABLE, PluginRouteTable } from '../plugin-route-table';

const c = initContract();
const acme = c.router(
  {
    listJobs: {
      method: 'GET',
      path: '/plugins/acme/servers/:id/jobs',
      query: z.object({ page: z.string().optional() }),
      responses: { 200: z.object({ id: z.string(), page: z.string().optional() }) },
    },
    addNote: {
      method: 'POST',
      path: '/plugins/acme/servers/:id/notes',
      body: z.object({ text: z.string() }),
      responses: { 201: z.object({ id: z.string(), text: z.string(), contextPath: z.string().nullable() }) },
    },
    getSecret: {
      method: 'GET',
      path: '/plugins/acme/servers/:id/secret',
      responses: { 200: z.object({}) },
    },
    getReport: {
      method: 'GET',
      path: '/plugins/acme/servers/:id/report',
      responses: { 200: z.object({}) },
    },
  },
  { pathPrefix: API_PREFIX },
);

const auditWrites: EventLogWrite[] = [];
const eventLog = {
  record: async (write: EventLogWrite): Promise<void> => {
    auditWrites.push(write);
  },
};
const guardedHandlers: string[] = [];
const accessLog = vi.fn<(line: string) => void>();

@Controller()
class AcmeController {
  constructor(private readonly context: ContextService) {}

  @PublicRoute()
  @TsRestHandler(acme.listJobs)
  listJobs() {
    return tsRestHandler(acme.listJobs, async ({ params, query }) => ({
      status: 200,
      body: { id: params.id, page: query.page },
    }));
  }

  @PublicRoute()
  @TsRestHandler(acme.addNote)
  addNote() {
    return tsRestHandler(acme.addNote, async ({ params, body }) => {
      const audit = createPluginAudit(
        eventLog,
        {
          organizationId: 'org-1',
          isStaff: false,
          requestId: this.context.requestId,
          actorFields: () => ({
            actorType: RequestSource.API,
            actorId: null,
            actorLabel: null,
            apiKeyId: null,
            apiKeyLabel: null,
          }),
          requestFields: () => this.context.requestFields(),
        },
        'acme',
      );
      await audit.record({ action: 'notes.add' });
      return {
        status: 201,
        body: { id: params.id, text: body.text, contextPath: this.context.requestFields().path },
      };
    });
  }

  @TsRestHandler(acme.getSecret)
  getSecret() {
    return tsRestHandler(acme.getSecret, async () => ({ status: 200, body: {} }));
  }

  @TsRestHandler(acme.getReport)
  getReport() {
    return tsRestHandler(acme.getReport, async () => ({ status: 200, body: {} }));
  }
}

@Module({ controllers: [AcmeController] })
class AcmePluginModule {}

@Global()
@Module({
  providers: [
    ContextService,
    { provide: OPERATOR_POLICY, useClass: DesignationOperatorPolicy },
    { provide: STAFF_HOST, useValue: null },
    { provide: 'LoggerServiceLoggingMiddleware', useValue: { log: accessLog } },
  ],
  exports: [ContextService],
})
class RequestContextModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(ContextMiddleware, LoggingMiddleware).forRoutes('*');
  }
}

@Injectable()
class HandlerRecorderGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    guardedHandlers.push(`${context.getClass().name}.${context.getHandler().name}`);
    return true;
  }
}

const POLICY: PluginRoutePolicy = {
  default: 'tenant',
  public: ['listJobs', 'addNote'],
  overrides: { getReport: 'operator' },
};

const SERVERS = { domain: 'servers', since: '2026-01-01', endsOn: '2027-01-01' };
const DECLARED: PluginPathAlias[] = [
  { ...SERVERS, method: 'GET', from: '/api/v1/admin/servers/:id/jobs', to: '/api/v1/plugins/acme/servers/:id/jobs' },
  { ...SERVERS, method: 'POST', from: '/api/v1/admin/servers/:id/notes', to: '/api/v1/plugins/acme/servers/:id/notes' },
  {
    ...SERVERS,
    method: 'GET',
    from: '/api/v1/admin/servers/:id/secret',
    to: '/api/v1/plugins/acme/servers/:id/secret',
  },
  {
    ...SERVERS,
    method: 'GET',
    from: '/api/v1/admin/servers/:id/report',
    to: '/api/v1/plugins/acme/servers/:id/report',
  },
  {
    domain: 'old',
    method: 'POST',
    from: '/api/v1/admin/old/:id/notes',
    to: '/api/v1/plugins/acme/servers/:id/notes',
    since: '2025-01-01',
    endsOn: '2026-01-01',
  },
];

const SESSION = { user: { id: 'user-1' }, session: { activeOrganizationId: 'org-1', createdAt: new Date(0) } };

const ENDED_MESSAGE =
  'POST /api/v1/admin/old/:id/notes ended on 2026-01-01. Use POST /api/v1/plugins/acme/servers/:id/notes.';

describe('path aliases in front of the identity guard and the audience guard (HTTP)', () => {
  let app: NestExpressApplication;
  let server: Server;
  let report: PluginRouteReport;
  const getSession = vi.fn();
  const verifyApiKey = vi.fn();
  const findOrganizationMember = vi.fn();
  const recordHit = vi.fn<(hit: PathAliasHit) => void>();

  function signIn(organization: { isInstanceOperator: boolean }) {
    getSession.mockResolvedValue(SESSION);
    findOrganizationMember.mockResolvedValue({
      role: 'member',
      assignedRoleId: 'role-member',
      user: { banned: false, banExpires: null },
      organization: { id: 'org-1', deletedAt: null, ...organization },
    });
  }

  beforeAll(async () => {
    report = await buildPluginRoutes([
      {
        pluginId: 'acme',
        manifest: { routePolicy: POLICY, contract: acme },
        moduleClass: AcmePluginModule,
        publicRoutes: POLICY.public ?? [],
      },
    ]);
    const routes = new PluginRouteTable();
    routes.load(report.routes);
    const aliases = new PathAliasTable();
    aliases.load(buildPathAliases([{ pluginId: 'acme', declared: DECLARED }], report.routes));

    const moduleRef = await Test.createTestingModule({
      imports: [RequestContextModule, AcmePluginModule],
      providers: [
        { provide: APP_GUARD, useClass: HandlerRecorderGuard },
        { provide: APP_GUARD, useClass: UnifiedIdentityGuard },
        { provide: APP_GUARD, useClass: PluginRouteAudienceGuard },
        { provide: PLUGIN_ROUTE_TABLE, useValue: routes },
        { provide: 'AUTH_CLIENT', useValue: { api: { getSession, verifyApiKey } } },
        { provide: AuthRepository, useValue: { findOrganizationMember, findStrictSsoGate: vi.fn().mockResolvedValue(null) } },
        { provide: PrismaClient, useValue: {} },
        { provide: RbacResolverService, useValue: { resolveEffectivePermissions: async () => new Set<string>() } },
        {
          provide: OperatorAudienceService,
          useValue: new OperatorAudienceService(new DesignationOperatorPolicy(), new NoStaffPolicy()),
        },
        { provide: ConfigService, useValue: { get: () => 'true' } },
        { provide: 'LoggerServiceUnifiedIdentityGuard', useValue: { error: vi.fn(), warn: vi.fn() } },
      ],
    }).compile();

    app = moduleRef.createNestApplication<NestExpressApplication>({ logger: false });
    applyPathAliases(app, aliases, { now: () => new Date('2026-06-01T00:00:00Z'), recordHit, logger: { log: vi.fn() } });
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    getSession.mockReset();
    getSession.mockResolvedValue(null);
    verifyApiKey.mockReset();
    verifyApiKey.mockResolvedValue({ valid: false, error: null });
    findOrganizationMember.mockReset();
    recordHit.mockClear();
    accessLog.mockClear();
    auditWrites.length = 0;
    guardedHandlers.length = 0;
  });

  it('builds the fixture with no route problem', () => {
    expect(report.problems).toEqual([]);
  });

  it('serves a POST on the old path from the real handler', async () => {
    const response = await request(server).post('/api/v1/admin/servers/42/notes').send({ text: 'hi' });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ id: '42', text: 'hi', contextPath: '/api/v1/admin/servers/42/notes' });
    expect(getSession).not.toHaveBeenCalled();
  });

  it('shows the route guards the real handler of an aliased call', async () => {
    await request(server).post('/api/v1/admin/servers/42/notes').send({ text: 'hi' });
    await request(server).get('/api/v1/admin/servers/42/secret');

    expect(guardedHandlers).toEqual(['AcmeController.addNote', 'AcmeController.getSecret']);
  });

  it('keeps the old path in the access log and in the plugin audit record', async () => {
    await request(server).post('/api/v1/admin/servers/42/notes?trace=1').send({ text: 'hi' });

    expect(auditWrites).toHaveLength(1);
    expect(auditWrites[0]).toMatchObject({
      actionKey: 'plugin.acme.notes.add',
      method: 'POST',
      path: '/api/v1/admin/servers/42/notes',
    });
    expect(accessLog).toHaveBeenCalledTimes(1);
    expect(accessLog.mock.calls[0][0]).toMatch(/^POST \/api\/v1\/admin\/servers\/42\/notes\?trace=1 201 /);
  });

  it('answers 401 on the old path of a tenant route as on its new path, and hands the cookie to the guard', async () => {
    await request(server).get('/api/v1/admin/servers/42/secret').set('Cookie', 's=1').expect(401);

    expect(getSession).toHaveBeenCalledTimes(1);
    expect(getSession.mock.calls[0][0].headers.cookie).toBe('s=1');

    await request(server).get('/api/v1/plugins/acme/servers/42/secret').expect(401);
  });

  it('hands the api key of the caller to the guard', async () => {
    await request(server).get('/api/v1/admin/servers/42/secret').set('x-api-key', 'k1').expect(401);

    expect(verifyApiKey.mock.calls).toEqual([[{ body: { key: 'k1' } }]]);
    expect(getSession).not.toHaveBeenCalled();
  });

  it('sets the three headers on a refused call and counts it with status 401', async () => {
    const response = await request(server).get('/api/v1/admin/servers/42/secret').set('Cookie', 's=1');

    expect(response.status).toBe(401);
    expect(response.headers.deprecation).toBe('@1767225600');
    expect(response.headers.sunset).toBe('Fri, 01 Jan 2027 00:00:00 GMT');
    expect(response.headers.link).toBe('</api/v1/plugins/acme/servers/42/secret>; rel="successor-version"');
    expect(recordHit.mock.calls).toEqual([
      [{ pluginId: 'acme', domain: 'servers', method: 'GET', from: '/api/v1/admin/servers/:id/secret', status: 401 }],
    ]);
  });

  it('answers a tenant caller on the old path of an operator route with the refusal of its new path', async () => {
    signIn({ isInstanceOperator: false });

    const onNewPath = await request(server).get('/api/v1/plugins/acme/servers/42/report');
    const onOldPath = await request(server).get('/api/v1/admin/servers/42/report');

    expect(onNewPath.status).toBe(403);
    expect(onNewPath.body).toEqual({ statusCode: 403, error: 'Forbidden', message: 'Operator access required' });
    expect(onOldPath.status).toBe(403);
    expect(onOldPath.body).toEqual(onNewPath.body);
    expect(recordHit.mock.calls.map(([hit]) => [hit.from, hit.status])).toEqual([
      ['/api/v1/admin/servers/:id/report', 403],
    ]);
  });

  it('lets an operator caller through the old path of an operator route as through its new path', async () => {
    signIn({ isInstanceOperator: true });

    await request(server).get('/api/v1/plugins/acme/servers/42/report').expect(200);
    await request(server).get('/api/v1/admin/servers/42/report').expect(200);
  });

  it('lets a tenant caller through the old path of a tenant route as through its new path', async () => {
    signIn({ isInstanceOperator: false });

    await request(server).get('/api/v1/plugins/acme/servers/42/secret').expect(200);
    await request(server).get('/api/v1/admin/servers/42/secret').expect(200);
  });

  it('builds an alias for a target of each audience and for a plugin with no route policy', async () => {
    const audienceOf = (path: string) => report.routes.find((route) => route.path === path)?.audience;
    const undeclared = await buildPluginRoutes([
      { pluginId: 'acme', manifest: { contract: acme }, moduleClass: AcmePluginModule, publicRoutes: [] },
    ]);

    expect(DECLARED.map((entry) => audienceOf(entry.to))).toEqual(['public', 'public', 'tenant', 'operator', 'public']);
    expect(new Set(undeclared.routes.map((route) => route.audience))).toEqual(new Set(['undeclared']));
    expect(buildPathAliases([{ pluginId: 'acme', declared: DECLARED }], undeclared.routes)).toHaveLength(
      DECLARED.length,
    );
  });

  it('hands the query to the handler', async () => {
    const response = await request(server).get('/api/v1/admin/servers/42/jobs?page=2');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ id: '42', page: '2' });
  });

  it('answers 410 for an ended entry before the guard runs', async () => {
    const response = await request(server).post('/api/v1/admin/old/42/notes').send({ text: 'hi' });

    expect(response.status).toBe(410);
    expect(response.body).toEqual({ statusCode: 410, error: 'Gone', message: ENDED_MESSAGE });
    expect(guardedHandlers).toEqual([]);
    expect(getSession).not.toHaveBeenCalled();
    expect(auditWrites).toEqual([]);
  });

  it('leaves a method that no entry names to the router', async () => {
    const response = await request(server).delete('/api/v1/admin/servers/42/notes');

    expect(response.status).toBe(404);
    expect(response.headers.sunset).toBeUndefined();
    expect(recordHit).not.toHaveBeenCalled();
  });

  it('sets no alias header on the new path', async () => {
    const response = await request(server).get('/api/v1/plugins/acme/servers/42/jobs');

    expect(response.status).toBe(200);
    expect(response.headers.deprecation).toBeUndefined();
    expect(recordHit).not.toHaveBeenCalled();
  });

  it('stops the build for an entry whose target is not a route of the plugin', () => {
    const declared = [{ ...DECLARED[0], to: '/api/v1/plugins/acme/servers/:id/job' }];

    let thrown: unknown;
    try {
      buildPathAliases([{ pluginId: 'acme', declared }], report.routes);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(PathAliasError);
    if (!(thrown instanceof PathAliasError)) return;
    expect(thrown.problems).toHaveLength(1);
    expect(thrown.problems[0].startsWith('[PA3] Plugin "acme"')).toBe(true);
  });

  it('records one hit for each aliased call', async () => {
    await request(server).post('/api/v1/admin/servers/42/notes').send({ text: 'hi' });
    await request(server).get('/api/v1/admin/servers/42/secret');
    await request(server).post('/api/v1/admin/old/42/notes').send({ text: 'hi' });

    expect(recordHit.mock.calls.map(([hit]) => [hit.from, hit.status])).toEqual([
      ['/api/v1/admin/servers/:id/notes', 201],
      ['/api/v1/admin/servers/:id/secret', 401],
      ['/api/v1/admin/old/:id/notes', 410],
    ]);
  });
});
