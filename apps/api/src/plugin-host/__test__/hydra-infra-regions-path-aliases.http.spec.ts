// proves over HTTP that the old admin regions paths reach the hydra-infra handlers for an API key of the operator organization.
// The first block fakes the regions service; the second runs the real one over a fake database client. Skips with no plugin.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  PLUGIN_DEVICE_OPS_REQUESTS,
  PLUGIN_DEVICE_TELEMETRY,
  PLUGIN_LIVE_OS_SETTINGS,
  PLUGIN_DHCP_REQUESTS,
  PLUGIN_EMAIL,
  PLUGIN_IPAM_PROVISIONING,
  PLUGIN_LIFECYCLE_REQUESTS,
  PLUGIN_NETPLAN_PUBLISHER,
  PLUGIN_SCHEMA_DB,
  PLUGIN_SERVER_DIAGNOSTICS,
  type PluginManifest,
} from '@hydrahost/plugin-sdk';
import type { Type } from '@nestjs/common';
import type * as ActiveRecord from '@repo/active-record';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadInstalledPlugin, usePathAliasHttpHarness } from './path-alias-http-harness';

const HYDRA_INFRA = '@hydrahost/plugin-hydra-infra';
const PLUGIN_ID = 'hydra-infra';

// the plugin loads its own CommonJS copy of the registry, so the fake client goes to that copy
const activeRecord = loadInstalledPlugin<typeof ActiveRecord>('@repo/active-record');
const backend = loadInstalledPlugin<{ HydraInfraModule: Type<unknown>; RegionsService: Type<unknown> }>(
  `${HYDRA_INFRA}/backend`,
);
const manifestModule = loadInstalledPlugin<{ hydraInfraManifest: PluginManifest }>(HYDRA_INFRA);

const ADMIN_ORG = 'org-admin';
const OTHER_ORG = 'org-tenant';
const OLD_ROOT = '/api/v1/admin/regions';
const NEW_ROOT = '/api/v1/plugins/hydra-infra/regions';
const REGION_ID = 'c0ffee00-1234-4abc-8def-0123456789ab';
const ZONE_ID = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const STAMP = '2026-11-01T00:00:00.000Z';
const SUNSET = 'Wed, 16 Jun 2027 00:00:00 GMT';
const DEPRECATION = `@${Date.parse('2026-12-16T00:00:00Z') / 1000}`;
const BOUNDARY = {
  type: 'MultiPolygon',
  coordinates: [
    [
      [
        [0, 0],
        [0, 1],
        [1, 1],
        [0, 0],
      ],
    ],
  ],
};
const REGION = {
  id: REGION_ID,
  name: 'North America',
  slug: 'north-america',
  description: null,
  color: null,
  centroidLat: 40,
  centroidLng: -100,
  priority: 100,
  boundary: BOUNDARY,
  createdAt: STAMP,
  updatedAt: STAMP,
};
const REGION_WITH_ZONES = {
  ...REGION,
  zoneCount: 1,
  zones: [{ id: ZONE_ID, name: 'zone-a', latitude: 1, longitude: 2, formattedAddress: '1 Main St', deviceCount: 3 }],
};
const LIST = { data: [REGION_WITH_ZONES], total: 1, page: 1, limit: 20, totalPages: 1 };
const CREATE_BODY = { name: 'North America', centroidLat: 40, centroidLng: -100, boundary: BOUNDARY };
const UPDATE_BODY = { name: 'Americas' };

const regions = {
  list: vi.fn(),
  getById: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
};

const ROUTES = [
  ['GET', '', '', undefined, 200, LIST, regions.list],
  ['GET', `/${REGION_ID}`, `/${REGION_ID}`, undefined, 200, REGION_WITH_ZONES, regions.getById],
  ['POST', '', '', CREATE_BODY, 201, REGION, regions.create],
  ['PATCH', `/${REGION_ID}`, `/${REGION_ID}`, UPDATE_BODY, 200, REGION, regions.update],
  ['DELETE', `/${REGION_ID}`, `/${REGION_ID}`, undefined, 204, {}, regions.delete],
] as const;

const plugin =
  backend && manifestModule
    ? {
        manifest: manifestModule.hydraInfraManifest,
        moduleClass: backend.HydraInfraModule,
        serviceClass: backend.RegionsService,
        publicRoutes: [],
      }
    : undefined;

const pluginSource = join(__dirname, '../../../../../packages/plugins/hydra-infra/package.json');

it.skipIf(!existsSync(pluginSource))('loads the hydra-infra plugin when the workspace holds its package', () => {
  expect(backend).toBeDefined();
  expect(manifestModule).toBeDefined();
});

describe.skipIf(!backend || !manifestModule)('the admin regions paths as aliases of the hydra-infra plugin (HTTP)', () => {
  const harness = usePathAliasHttpHarness({
    plugin,
    service: regions,
    staffOrganizationId: ADMIN_ORG,
    pluginConfig: { adminOrganizationId: ADMIN_ORG },
    hostProviders: [
      { provide: PLUGIN_SCHEMA_DB, useValue: {} },
      { provide: PLUGIN_EMAIL, useValue: { send: vi.fn() } },
      { provide: PLUGIN_DEVICE_OPS_REQUESTS, useValue: {} },
      { provide: PLUGIN_SERVER_DIAGNOSTICS, useValue: {} },
      { provide: PLUGIN_LIFECYCLE_REQUESTS, useValue: {} },
      { provide: PLUGIN_DEVICE_TELEMETRY, useValue: { markManufacturerDirty: vi.fn() } },
      { provide: PLUGIN_NETPLAN_PUBLISHER, useValue: { refreshForDevice: vi.fn() } },
      { provide: PLUGIN_LIVE_OS_SETTINGS, useValue: { republishDeviceModel: vi.fn() } },
      {
        provide: PLUGIN_IPAM_PROVISIONING,
        useValue: { setPrefixVrrpVip: vi.fn(), clearPrefixVrrpVip: vi.fn() },
      },
      {
        provide: PLUGIN_DHCP_REQUESTS,
        useValue: { listPrefixReservations: vi.fn(), republishPrefix: vi.fn(), republishZoneOps: vi.fn() },
      },
    ],
    defaultRoleKeys: [],
  });
  const { keyOf, recordHit } = harness;

  function call(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body?: object) {
    const agent = request(harness.server);
    const pending = { GET: agent.get, POST: agent.post, PATCH: agent.patch, DELETE: agent.delete }[method](path);
    return body ? pending.send(body) : pending;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    regions.list.mockResolvedValue(LIST);
    regions.getById.mockResolvedValue(REGION_WITH_ZONES);
    regions.create.mockResolvedValue(REGION);
    regions.update.mockResolvedValue(REGION);
    regions.delete.mockResolvedValue(undefined);
  });

  it('builds the routes of the plugin with no problem', () => {
    expect(harness.report.problems).toEqual([]);
  });

  it('declares one alias below the admin root for each old route, with the method of its target', () => {
    const declared = (manifestModule?.hydraInfraManifest.pathAliases ?? [])
      .filter(({ from }) => from.startsWith(OLD_ROOT))
      .map(({ method, from, to }) => `${method} ${from.slice(OLD_ROOT.length)} -> ${to.slice(NEW_ROOT.length)}`);

    expect(declared.sort()).toEqual(
      ['GET  -> ', 'GET /:id -> /:id', 'POST  -> ', 'PATCH /:id -> /:id', 'DELETE /:id -> /:id'].sort(),
    );
  });

  it('serves the old list path with the rows of the plugin and the alias headers', async () => {
    keyOf(ADMIN_ORG);

    const response = await request(harness.server).get(OLD_ROOT).set('x-api-key', 'k1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(LIST);
    expect(response.headers.deprecation).toBe(DEPRECATION);
    expect(response.headers.sunset).toBe(SUNSET);
    expect(response.headers.link).toBe(`<${NEW_ROOT}>; rel="successor-version"`);
    expect(recordHit.mock.calls).toEqual([
      [{ pluginId: PLUGIN_ID, domain: 'regions', method: 'GET', from: OLD_ROOT, status: 200 }],
    ]);
  });

  it.each(ROUTES)(
    'reaches the handler of the old path %s "%s" as of its new path',
    async (method, oldSuffix, newSuffix, body, status, expected, handler) => {
      keyOf(ADMIN_ORG);

      const onOldPath = await call(method, `${OLD_ROOT}${oldSuffix}`, body).set('x-api-key', 'k1');
      const onNewPath = await call(method, `${NEW_ROOT}${newSuffix}`, body).set('x-api-key', 'k1');

      expect(onOldPath.status).toBe(status);
      expect(onOldPath.body).toEqual(expected);
      expect(onOldPath.headers.deprecation).toBe(DEPRECATION);
      expect(onOldPath.headers.sunset).toBe(SUNSET);
      expect(onOldPath.headers.link).toBe(`<${NEW_ROOT}${newSuffix}>; rel="successor-version"`);
      expect(onNewPath.status).toBe(status);
      expect(onNewPath.headers.sunset).toBeUndefined();
      expect(onOldPath.text).toBe(onNewPath.text);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(Object.values(regions).filter((other) => other !== handler && other.mock.calls.length > 0)).toEqual([]);
    },
  );

  it('passes the id, the create body and the update body of the old path to the service', async () => {
    keyOf(ADMIN_ORG);

    await request(harness.server).get(`${OLD_ROOT}/${REGION_ID}`).set('x-api-key', 'k1');
    await request(harness.server).post(OLD_ROOT).send(CREATE_BODY).set('x-api-key', 'k1');
    await request(harness.server).patch(`${OLD_ROOT}/${REGION_ID}`).send(UPDATE_BODY).set('x-api-key', 'k1');
    await request(harness.server).delete(`${OLD_ROOT}/${REGION_ID}`).set('x-api-key', 'k1');

    expect(regions.getById.mock.calls).toEqual([[REGION_ID]]);
    expect(regions.create.mock.calls).toEqual([[CREATE_BODY]]);
    expect(regions.update.mock.calls).toEqual([[REGION_ID, UPDATE_BODY]]);
    expect(regions.delete.mock.calls).toEqual([[REGION_ID]]);
  });

  it.each(ROUTES)(
    'refuses a key of another organization on the old path %s "%s" with 403, and still sets the alias headers',
    async (method, oldSuffix, _newSuffix, body, _status, _expected, handler) => {
      keyOf(OTHER_ORG);

      const response = await call(method, `${OLD_ROOT}${oldSuffix}`, body).set('x-api-key', 'k1');

      expect(response.status).toBe(403);
      expect(response.headers.deprecation).toBe(DEPRECATION);
      expect(response.headers.sunset).toBe(SUNSET);
      expect(response.headers.link).toContain('rel="successor-version"');
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it.each(ROUTES)(
    'refuses a call with no credential on the old path %s "%s" with 401',
    async (method, oldSuffix, _newSuffix, body, _status, _expected, handler) => {
      const response = await call(method, `${OLD_ROOT}${oldSuffix}`, body);

      expect(response.status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    },
  );
});

const READ_KEY = 'admin.regions:read';
const OPERATOR_REFUSAL = 'Operator access required';
const NO_PERMISSION = 'You do not have permission to perform this action';
const findMany = vi.fn();
const count = vi.fn();
const PATHS = [
  ['the old path', OLD_ROOT],
  ['the new path', NEW_ROOT],
] as const;

describe.skipIf(!backend || !manifestModule || !activeRecord)(
  'the regions routes for each caller, with the real regions service (HTTP)',
  () => {
    const realPlugin =
      backend && manifestModule
        ? { manifest: manifestModule.hydraInfraManifest, moduleClass: backend.HydraInfraModule, publicRoutes: [] }
        : undefined;
    const harness = usePathAliasHttpHarness({
      plugin: realPlugin,
      staffOrganizationId: ADMIN_ORG,
      pluginConfig: { adminOrganizationId: ADMIN_ORG },
      hostProviders: [
        { provide: PLUGIN_DEVICE_OPS_REQUESTS, useValue: {} },
        { provide: PLUGIN_SERVER_DIAGNOSTICS, useValue: {} },
        { provide: PLUGIN_LIFECYCLE_REQUESTS, useValue: {} },
        { provide: PLUGIN_DEVICE_TELEMETRY, useValue: { markManufacturerDirty: vi.fn() } },
        { provide: PLUGIN_NETPLAN_PUBLISHER, useValue: { refreshForDevice: vi.fn() } },
        { provide: PLUGIN_LIVE_OS_SETTINGS, useValue: { republishDeviceModel: vi.fn() } },
        {
          provide: PLUGIN_IPAM_PROVISIONING,
          useValue: { setPrefixVrrpVip: vi.fn(), clearPrefixVrrpVip: vi.fn() },
        },
        {
          provide: PLUGIN_DHCP_REQUESTS,
          useValue: { listPrefixReservations: vi.fn(), republishPrefix: vi.fn(), republishZoneOps: vi.fn() },
        },
      ],
      defaultRoleKeys: [READ_KEY],
    });
    const { keyOf, sessionOf } = harness;

    beforeEach(() => {
      vi.clearAllMocks();
      findMany.mockResolvedValue([]);
      count.mockResolvedValue(0);
      activeRecord?.ActiveRecordRegistry.configureForTest({ region: { findMany, count } }, null);
    });

    it('gives each route of the plugin the operator audience, aliased or not', () => {
      expect(harness.report.problems).toEqual([]);
      expect(harness.report.routes.map((route) => route.audience)).toEqual(harness.report.routes.map(() => 'operator'));
    });

    it.each(PATHS)('passes a granted key of the staff organization with the read key on %s', async (_, root) => {
      keyOf(ADMIN_ORG, { operatorScopeGranted: true });

      const response = await request(harness.server).get(root).set('x-api-key', 'k1');

      expect(response.status).toBe(200);
      expect(response.body.data).toEqual([]);
    });

    it.each(PATHS)('refuses a key of the staff organization with no grant on %s', async (_, root) => {
      keyOf(ADMIN_ORG, { operatorScopeGranted: false });

      const response = await request(harness.server).get(root).set('x-api-key', 'k1');

      expect(response.status).toBe(403);
      expect(response.body.message).toBe(OPERATOR_REFUSAL);
      expect(findMany).not.toHaveBeenCalled();
    });

    it.each(PATHS)('refuses a granted key whose role lacks the key of the action on %s', async (_, root) => {
      keyOf(ADMIN_ORG, { operatorScopeGranted: true });

      const response = await request(harness.server).delete(`${root}/${REGION_ID}`).set('x-api-key', 'k1');

      expect(response.status).toBe(403);
      expect(response.body.message).toBe(NO_PERMISSION);
    });

    it.each(PATHS)('refuses a key of a customer organization on %s', async (_, root) => {
      keyOf(OTHER_ORG, { operatorScopeGranted: true });

      const response = await request(harness.server).get(root).set('x-api-key', 'k1');

      expect(response.status).toBe(403);
      expect(response.body.message).toBe(OPERATOR_REFUSAL);
      expect(findMany).not.toHaveBeenCalled();
    });

    it.each(PATHS)('refuses a session of the staff organization that is not staff on %s', async (_, root) => {
      const { headers } = sessionOf(ADMIN_ORG, { staff: false });

      const response = await request(harness.server).get(root).set(headers);

      expect(response.status).toBe(403);
      expect(response.body.message).toBe(OPERATOR_REFUSAL);
    });

    it('keeps a route with no alias in the operator audience', async () => {
      const unaliased = harness.report.routes.filter((route) => !route.path.includes('/regions'));
      keyOf(OTHER_ORG, { operatorScopeGranted: true });

      const response = await request(harness.server).get('/api/v1/plugins/hydra-infra/racks').set('x-api-key', 'k1');

      expect(unaliased.length).toBeGreaterThan(0);
      expect(unaliased.map((route) => route.audience)).toEqual(unaliased.map(() => 'operator'));
      expect(response.status).toBe(403);
      expect(response.body.message).toBe(OPERATOR_REFUSAL);
    });
  },
);
