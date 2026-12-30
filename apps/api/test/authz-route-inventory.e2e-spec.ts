// Calls every tenant GET route without a path parameter of the e2e config and support/authz-inventory-plugins.ts with an Owner key scoped to ssh-key:read.
// A route that answers anything but 403 needs an entry in support/authz-route-baseline.ts.
import { INestApplication } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { AuthClient } from '@repo/auth';
import { OrganizationMembershipRole } from '@repo/database';
import { request as httpRequest, type Server } from 'http';
import type * as ControllerRoutePaths from '../src/common/controller-route-paths';
import { makeAuthzFixtures } from './support/authz-fixtures';
import { enableInventoryPlugins, EXCLUDED_PLUGINS, type InventoryPlugin } from './support/authz-inventory-plugins';
import { baselineKey, GET_ROUTE_BASELINE, PROBE_QUERIES } from './support/authz-route-baseline';

const UNRELATED_PERMISSION = 'ssh-key:read';
const KEY_REQUEST_BUDGET = 50;

function hasPathParameter(path: string): boolean {
  return /[:*()?]/.test(path);
}

async function discoverTenantGetPaths(
  { collectModuleControllers, controllerHandlers }: typeof ControllerRoutePaths,
  root: Parameters<typeof ControllerRoutePaths.collectModuleControllers>[0],
): Promise<string[]> {
  const controllers = await collectModuleControllers(root);
  const paths = new Set<string>();
  for (const controller of controllers) {
    for (const handler of controllerHandlers(controller)) {
      if (handler.method !== 'GET' || handler.publicMark) continue;
      for (const path of handler.paths) if (!hasPathParameter(path)) paths.add(path);
    }
  }
  return [...paths].sort();
}

describe('tenant read route inventory (e2e)', () => {
  let app: INestApplication;
  let server: Server;
  let routes: string[];
  let fx: ReturnType<typeof makeAuthzFixtures>;
  let actor: { orgId: string; userId: string; authKey: { key: string } };
  let apiKey: string;
  let requestsOnKey = 0;
  let inventoryPlugins: InventoryPlugin[];
  let restorePluginEnv: () => void;

  // Each API key has its own rate limit window, so a long sweep rotates to a fresh key of the same Owner
  async function statusOf(path: string): Promise<number> {
    if (requestsOnKey >= KEY_REQUEST_BUDGET) {
      apiKey = (await fx.mkKey(actor.userId, actor.orgId, [UNRELATED_PERMISSION])).key;
      requestsOnKey = 0;
    }
    requestsOnKey += 1;
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('the test server is not listening on a port');
    const { port } = address;
    return new Promise((resolve, reject) => {
      const req = httpRequest(
        { hostname: '127.0.0.1', port, path, method: 'GET', headers: { 'x-api-key': apiKey } },
        (res) => {
          resolve(res.statusCode ?? 0);
          req.destroy();
        },
      );
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ECONNRESET') reject(error);
      });
      req.end();
    });
  }

  beforeAll(async () => {
    const inventory = enableInventoryPlugins();
    inventoryPlugins = inventory.enabled;
    restorePluginEnv = inventory.restore;
    // the plugin registry reads the environment when it is first imported, so these load after the overlay is set
    const controllerRoutePaths = await import('../src/common/controller-route-paths');
    const { composeHubModule } = await import('../src/hub-module');
    const { PrismaClient } = await import('../src/prisma/prisma.client');
    const hubModule = await composeHubModule({ applyPluginMigrations: true });
    routes = await discoverTenantGetPaths(controllerRoutePaths, hubModule);
    const moduleFixture: TestingModule = await Test.createTestingModule({ imports: [hubModule] }).compile();
    app = moduleFixture.createNestApplication();
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer() as Server;
    fx = makeAuthzFixtures(app.get(PrismaClient), app.get<AuthClient>('AUTH_CLIENT'));
    actor = await fx.actor(OrganizationMembershipRole.Owner, [UNRELATED_PERMISSION]);
    apiKey = actor.authKey.key;
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    restorePluginEnv?.();
  });

  it('finds the tenant read routes', () => {
    expect(routes).toContain('/api/v1/servers');
    expect(routes).toContain('/api/v1/organizations/api-keys');
    expect(routes.length).toBeGreaterThan(50);
    for (const plugin of inventoryPlugins) expect(routes).toContain(plugin.probeRoute);
  });

  it('enables or excludes on purpose every plugin of the registry', async () => {
    const { pluginStatus } = await import('@hydrahost/plugins-config');
    const unswept = pluginStatus.plugins
      .filter((row) => !row.enabled && !(row.id in EXCLUDED_PLUGINS))
      .map((row) => row.id);
    expect(unswept).toEqual([]);
    const enabledIds = new Set(pluginStatus.plugins.filter((row) => row.enabled).map((row) => row.id));
    expect(inventoryPlugins.filter((plugin) => !enabledIds.has(plugin.id)).map((plugin) => plugin.id)).toEqual([]);
  });

  it('lets the probe key read what its own scope grants', async () => {
    expect(await statusOf('/api/v1/sshkeys')).toBe(200);
  });

  it('answers 403 on every tenant read route outside the baseline', async () => {
    const baseline = new Set(GET_ROUTE_BASELINE.map(baselineKey));
    const offenders: string[] = [];
    for (const path of routes) {
      if (baseline.has(baselineKey({ method: 'GET', path }))) continue;
      const status = await statusOf(`${path}${PROBE_QUERIES[path] ?? ''}`);
      if (status !== 403) offenders.push(`GET ${path} answered ${status}`);
    }
    expect(offenders).toEqual([]);
  }, 300_000);

  it('keeps the baseline routes inside the statuses of their entries', async () => {
    const offenders: string[] = [];
    for (const entry of GET_ROUTE_BASELINE) {
      const status = await statusOf(entry.path);
      if (!entry.statuses.includes(status)) offenders.push(`GET ${entry.path} answered ${status}`);
    }
    expect(offenders).toEqual([]);
  }, 300_000);
});
