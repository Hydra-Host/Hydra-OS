// proves over HTTP, with the two global guards that AuthModule registers, that the route table of a plugin module
// decides which route needs no session and which caller an operator or staff route accepts, identity guard first.
import type { PluginRoutePolicy } from '@hydrahost/plugin-sdk';
import { PublicRoute } from '@hydrahost/plugin-sdk/nest';
import pluginsConfig from '@hydrahost/plugins-config';
import {
  type CanActivate,
  type ClassProvider,
  Controller,
  Get,
  HttpStatus,
  ImATeapotException,
  type INestApplication,
  Injectable,
  Module,
  type Provider,
  type Type,
} from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { Test, type TestingModule } from '@nestjs/testing';
import { API_PREFIX } from '@repo/api-client';
import { RbacResolverService } from '@repo/auth/rbac';
import { isRecord } from '@repo/utils';
import { initContract } from '@ts-rest/core';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import type { Server } from 'http';
import { AuthModule } from 'src/auth/auth.module';
import { AuthRepository } from 'src/auth/auth.repo';
import { Public } from 'src/auth/decorators/public.decorator';
import { SessionOnly } from 'src/auth/decorators/session-only.decorator';
import { UnifiedIdentityGuard } from 'src/auth/unified-identity.guard';
import { OperatorAudienceService } from 'src/common/authz/operator-audience';
import { DesignationOperatorPolicy, OPERATOR_POLICY } from 'src/common/authz/operator-policy';
import { NoStaffPolicy } from 'src/common/authz/staff-policy';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { managedEditionInstalled } from '../../../test/hydraos-test-config';
import { PluginRouteAudienceGuard } from '../plugin-route-audience.guard';
import {
  assertPluginRoutePolicies,
  buildPluginRoutes,
  type PluginRoute,
  type PluginRouteReport,
  type PluginRouteSource,
} from '../plugin-route-policy';
import { PLUGIN_ROUTE_TABLE, PluginRouteTable } from '../plugin-route-table';

const c = initContract();
const offers = c.router(
  {
    getOffers: { method: 'GET', path: '/plugins/acme/offers', responses: { 200: z.object({}) } },
    getSecret: { method: 'GET', path: '/plugins/acme/secret', responses: { 200: z.object({}) } },
  },
  { pathPrefix: API_PREFIX },
);
const things = c.router(
  {
    listThings: { method: 'GET', path: '/plugins/acme/things', responses: { 200: z.object({}) } },
    saveThing: { method: 'POST', path: '/plugins/acme/things', body: z.object({}), responses: { 201: z.object({}) } },
  },
  { pathPrefix: API_PREFIX },
);
const gated = c.router(
  {
    getReport: { method: 'GET', path: '/plugins/acme/report', responses: { 200: z.object({}) } },
    getLedger: { method: 'GET', path: '/plugins/acme/ledger', responses: { 200: z.object({}) } },
    getProfile: { method: 'GET', path: '/plugins/acme/profile', responses: { 200: z.object({}) } },
  },
  { pathPrefix: API_PREFIX },
);

@Controller()
class OffersController {
  @PublicRoute()
  @TsRestHandler(offers.getOffers)
  offers() {
    return tsRestHandler(offers.getOffers, async () => ({ status: 200, body: {} }));
  }

  @PublicRoute()
  @TsRestHandler(offers.getSecret)
  secret() {
    return tsRestHandler(offers.getSecret, async () => ({ status: 200, body: {} }));
  }
}

@Controller()
class ThingsController {
  @TsRestHandler(things)
  handle() {
    return tsRestHandler(things, {
      listThings: async () => ({ status: 200, body: {} }),
      saveThing: async () => ({ status: 201, body: {} }),
    });
  }
}

@Controller()
class GatedController {
  @TsRestHandler(gated.getReport)
  report() {
    return tsRestHandler(gated.getReport, async () => ({ status: 200, body: {} }));
  }

  @TsRestHandler(gated.getLedger)
  ledger() {
    return tsRestHandler(gated.getLedger, async () => ({ status: 200, body: {} }));
  }

  @SessionOnly()
  @TsRestHandler(gated.getProfile)
  profile() {
    return tsRestHandler(gated.getProfile, async () => ({ status: 200, body: {} }));
  }
}

@Module({ controllers: [OffersController, ThingsController, GatedController] })
class AcmePluginModule {}

@Controller(`${API_PREFIX.slice(1)}/host`)
class HostController {
  @Public()
  @Get('open')
  open() {
    return {};
  }

  @Get('closed')
  closed() {
    return {};
  }
}

const POLICY: PluginRoutePolicy = {
  default: 'tenant',
  public: ['getOffers', 'saveThing'],
  overrides: { getReport: 'operator', getLedger: 'staff', getProfile: 'operator' },
};

function isAppGuard(provider: unknown): provider is ClassProvider {
  return isRecord(provider) && provider.provide === APP_GUARD && typeof provider.useClass === 'function';
}

function appGuardsOf(moduleClass: object): ClassProvider[] {
  const providers: unknown = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, moduleClass);
  return Array.isArray(providers) ? providers.filter(isAppGuard) : [];
}

const SESSION = { user: { id: 'user-1' }, session: { activeOrganizationId: 'org-1', createdAt: new Date(0) } };

function guardProviders(
  table: PluginRouteTable,
  getSession: () => unknown,
  findOrganizationMember: () => unknown,
): Provider[] {
  return [
    ...appGuardsOf(AuthModule),
    { provide: PLUGIN_ROUTE_TABLE, useValue: table },
    { provide: 'AUTH_CLIENT', useValue: { api: { getSession } } },
    { provide: AuthRepository, useValue: { findOrganizationMember, findStrictSsoGate: async () => null } },
    { provide: PrismaClient, useValue: { user: { findUnique: async () => null } } },
    { provide: RbacResolverService, useValue: { resolveEffectivePermissions: async () => new Set<string>() } },
    {
      provide: OperatorAudienceService,
      useValue: new OperatorAudienceService(new DesignationOperatorPolicy(), new NoStaffPolicy()),
    },
    { provide: ConfigService, useValue: { get: () => 'true' } },
    { provide: 'LoggerServiceUnifiedIdentityGuard', useValue: { error: vi.fn() } },
    { provide: OPERATOR_POLICY, useClass: DesignationOperatorPolicy },
    ContextService,
  ];
}

async function startApp(moduleRef: TestingModule): Promise<INestApplication> {
  const app = moduleRef.createNestApplication();
  const contextService = app.get(ContextService);
  app.use((_req: unknown, _res: unknown, next: () => void) => contextService.run({ requestId: 'test-req' }, next));
  await app.listen(0, '127.0.0.1');
  return app;
}

describe('plugin route table behind the identity guard (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  let report: PluginRouteReport;
  const getSession = vi.fn();
  const findOrganizationMember = vi.fn();
  const guards = appGuardsOf(AuthModule);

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
        manifest: { routePolicy: POLICY, contract: { ...offers, ...things, ...gated } },
        moduleClass: AcmePluginModule,
        publicRoutes: POLICY.public ?? [],
      },
    ]);
    const table = new PluginRouteTable();
    table.load(report.routes);

    const moduleRef = await Test.createTestingModule({
      imports: [AcmePluginModule],
      controllers: [HostController],
      providers: guardProviders(table, getSession, findOrganizationMember),
    }).compile();

    app = await startApp(moduleRef);
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    getSession.mockReset();
    getSession.mockResolvedValue(null);
    findOrganizationMember.mockReset();
  });

  it('runs the identity guard of AuthModule before its audience guard', () => {
    expect(guards.map((guard) => guard.useClass)).toEqual([UnifiedIdentityGuard, PluginRouteAudienceGuard]);
  });

  it('lets a marked route that routePolicy.public lists answer with no credential', async () => {
    await request(server).get('/api/v1/plugins/acme/offers').expect(200);

    expect(getSession).not.toHaveBeenCalled();
  });

  it('flags the marked route that routePolicy.public does not list as R1 at build time', () => {
    expect(report.problems.map((problem) => [problem.code, problem.message.includes('"getSecret"')])).toEqual([
      ['R1', true],
    ]);
  });

  it('stops the boot with R5 for a policy whose default is public, so no table makes its routes public', async () => {
    const routePolicy: PluginRoutePolicy = JSON.parse('{"default":"public"}');
    const open = await buildPluginRoutes([
      {
        pluginId: 'acme',
        manifest: { routePolicy, contract: { ...offers, ...things, ...gated } },
        moduleClass: AcmePluginModule,
        publicRoutes: [],
      },
    ]);

    expect(() => assertPluginRoutePolicies(open, { log: vi.fn(), warn: vi.fn() })).toThrow(/\[R5\]/);
  });

  it('answers 401 for a marked route that routePolicy.public does not list', async () => {
    await request(server).get('/api/v1/plugins/acme/secret').expect(401);

    expect(getSession).toHaveBeenCalledOnce();
  });

  it('gives each route of a multi-route ts-rest handler its own audience', async () => {
    await request(server).post('/api/v1/plugins/acme/things').send({}).expect(201);
    expect(getSession).not.toHaveBeenCalled();

    await request(server).get('/api/v1/plugins/acme/things').expect(401);
    expect(getSession).toHaveBeenCalledOnce();
  });

  it('keeps the decorator rule for a controller outside the table', async () => {
    await request(server).get('/api/v1/host/open').expect(200);
    expect(getSession).not.toHaveBeenCalled();

    await request(server).get('/api/v1/host/closed').expect(401);
    expect(getSession).toHaveBeenCalledOnce();
  });

  it('answers 401 on an operator route and on a staff route with no session', async () => {
    await request(server).get('/api/v1/plugins/acme/report').expect(401);
    await request(server).get('/api/v1/plugins/acme/ledger').expect(401);
  });

  it('answers 403 for a tenant caller on an operator route', async () => {
    signIn({ isInstanceOperator: false });

    const response = await request(server).get('/api/v1/plugins/acme/report').expect(403);

    expect(response.body.message).toBe('Operator access required');
  });

  it('answers 200 for an operator caller on an operator route', async () => {
    signIn({ isInstanceOperator: true });

    await request(server).get('/api/v1/plugins/acme/report').expect(200);
  });

  it('answers 403 on a staff route for an operator caller that is not staff', async () => {
    signIn({ isInstanceOperator: true });

    const response = await request(server).get('/api/v1/plugins/acme/ledger').expect(403);

    expect(response.body.message).toBe('Staff access required');
  });

  it('lets a signed-in caller through a tenant route', async () => {
    signIn({ isInstanceOperator: false });

    await request(server).get('/api/v1/plugins/acme/things').expect(200);
  });

  it('answers 403 on an operator route whose handler is session-only, because no identity exists', async () => {
    getSession.mockResolvedValue(SESSION);

    const response = await request(server).get('/api/v1/plugins/acme/profile').expect(403);

    expect(response.body.message).toBe('Operator access required');
  });
});

const withPolicy = pluginsConfig
  .map((entry) => entry.plugin)
  .filter((plugin) => plugin.backendModule !== undefined && plugin.routePolicy !== undefined);

const SEND: Record<string, (server: Server, path: string) => request.Test> = {
  GET: (server, path) => request(server).get(path),
  POST: (server, path) => request(server).post(path).send({}),
  PUT: (server, path) => request(server).put(path).send({}),
  PATCH: (server, path) => request(server).patch(path).send({}),
  DELETE: (server, path) => request(server).delete(path),
};

@Injectable()
class StopBeforePluginCode implements CanActivate {
  canActivate(): boolean {
    throw new ImATeapotException();
  }
}

describe('public routes of the registry plugins behind the host guards (HTTP)', () => {
  let app: INestApplication;
  let server: Server;
  const sources: Omit<PluginRouteSource, 'publicRoutes'>[] = [];
  const table = new PluginRouteTable();
  const getSession = vi.fn();

  function declaredPublic(source: Pick<PluginRouteSource, 'manifest'>): readonly string[] {
    return source.manifest.routePolicy?.public ?? [];
  }

  function markedOrDeclared(routes: readonly PluginRoute[], declared: readonly string[]): PluginRoute[] {
    return routes.filter((route) => route.publicMark || declared.includes(route.id));
  }

  async function publicRoutes(granted: boolean): Promise<PluginRoute[]> {
    const found: PluginRoute[] = [];
    const loaded: PluginRoute[] = [];
    for (const source of sources) {
      const { routes } = await buildPluginRoutes([{ ...source, publicRoutes: granted ? declaredPublic(source) : [] }]);
      loaded.push(...routes);
      found.push(...markedOrDeclared(routes, declaredPublic(source)));
    }
    table.load(loaded);
    return found;
  }

  function sendWithNoSession(route: PluginRoute): request.Test {
    const send = SEND[route.method];
    if (!send) throw new Error(`no request for the method ${route.method}`);
    return send(server, route.path);
  }

  beforeAll(async () => {
    const modules: Type<unknown>[] = [];
    for (const plugin of withPolicy) {
      if (!plugin.backendModule) throw new Error(`${plugin.id} has no backend module`);
      const loaded = await plugin.backendModule();
      const moduleClass = typeof loaded === 'function' ? loaded : loaded.default;
      const source = { pluginId: plugin.id, manifest: plugin, moduleClass };
      const { routes } = await buildPluginRoutes([{ ...source, publicRoutes: [] }]);
      if (markedOrDeclared(routes, declaredPublic(source)).length === 0) continue;
      modules.push(moduleClass);
      sources.push(source);
    }

    const moduleRef = await Test.createTestingModule({
      imports: modules,
      providers: [
        ...guardProviders(table, getSession, vi.fn()),
        { provide: APP_GUARD, useClass: StopBeforePluginCode },
      ],
    })
      .useMocker(() => ({}))
      .compile();

    app = await startApp(moduleRef);
    server = app.getHttpServer();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    getSession.mockReset();
    getSession.mockResolvedValue(null);
  });

  it.runIf(managedEditionInstalled())('finds a plugin with a public route on the internal tree', () => {
    expect(sources.map((source) => source.pluginId)).not.toEqual([]);
  });

  it('passes the host guards with no session on each public route that a layer grants', async ({ skip }) => {
    skip(sources.length === 0, 'no installed plugin has a public route');
    for (const route of await publicRoutes(true)) {
      const response = await sendWithNoSession(route);

      expect(response.status, `${route.pluginId} ${route.method} ${route.path}`).toBe(HttpStatus.I_AM_A_TEAPOT);
    }
    expect(getSession).not.toHaveBeenCalled();
  });

  it('answers 401 with no session on each public route that no layer grants', async ({ skip }) => {
    skip(sources.length === 0, 'no installed plugin has a public route');
    const routes = await publicRoutes(false);
    for (const route of routes) {
      const response = await sendWithNoSession(route);

      expect(response.status, `${route.pluginId} ${route.method} ${route.path}`).toBe(HttpStatus.UNAUTHORIZED);
    }
    expect(getSession).toHaveBeenCalledTimes(routes.length);
  });
});
