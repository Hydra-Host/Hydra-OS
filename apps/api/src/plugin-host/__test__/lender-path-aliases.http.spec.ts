// proves over HTTP that the old admin lender paths reach the operator handlers of the lender plugin for an API key
// that holds the key of the action, under a bound staff policy. The service and the role resolver are fakes. Skips with no plugin.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { PLUGIN_EMAIL, PLUGIN_SCHEMA_DB, type PluginManifest } from '@hydrahost/plugin-sdk';
import type { Type } from '@nestjs/common';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadInstalledPlugin, usePathAliasHttpHarness } from './path-alias-http-harness';

const LENDER = '@hydrahost/plugin-lender-device-associations';
const PLUGIN_ID = 'lender-device-associations';

const backend = loadInstalledPlugin<{
  LenderDeviceAssociationsModule: Type<unknown>;
  LenderDeviceAssociationsService: Type<unknown>;
}>(`${LENDER}/backend`);
const manifestModule = loadInstalledPlugin<{ lenderDeviceAssociationsManifest: PluginManifest }>(LENDER);

const ADMIN_ORG = 'org-admin';
const OTHER_ORG = 'org-tenant';
const OLD_ROOT = '/api/v1/admin/lender-device-associations';
const NEW_ROOT = '/api/v1/plugins/lender-device-associations/operator';
const LENDER_ORG = '3f0c2a1e-5b7d-4c8e-9a1f-2b3c4d5e6f70';
const DEVICE = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const ASSOCIATION_ID = 'c0ffee00-1234-4abc-8def-0123456789ab';
const CREATED_AT = '2026-11-01T00:00:00.000Z';
const ASSOCIATION = { id: ASSOCIATION_ID, organizationId: LENDER_ORG, deviceId: DEVICE, createdAt: CREATED_AT };
const LIST_ITEM = {
  ...ASSOCIATION,
  organizationName: 'Lender One',
  deviceName: 'gpu-node-1',
  deviceStatus: 'inventory',
  serial: 'SN-1',
  gpuModel: 'NVIDIA H100',
  gpuCount: 8,
  gpus: [],
  siteName: 'zone-a',
};
const ORGANIZATION = { id: LENDER_ORG, name: 'Lender One', deviceCount: 1 };
const BULK_CREATED = { created: 1, skipped: 0 };
const BULK_DELETED = { deleted: 1 };
const READ = 'admin.lender-associations:read';
const CREATE = 'admin.lender-associations:create';
const DELETE = 'admin.lender-associations:delete';
const NO_PERMISSION = 'You do not have permission to perform this action';

const lender = {
  listAll: vi.fn(),
  listLenderOrganizations: vi.fn(),
  create: vi.fn(),
  bulkCreate: vi.fn(),
  bulkDelete: vi.fn(),
  deleteById: vi.fn(),
};

const ROUTES = [
  ['GET', '', '/associations', undefined, 200, [LIST_ITEM], lender.listAll],
  ['GET', '/lender-organizations', '/organizations', undefined, 200, [ORGANIZATION], lender.listLenderOrganizations],
  ['POST', '', '/associations', { organizationId: LENDER_ORG, deviceId: DEVICE }, 201, ASSOCIATION, lender.create],
  [
    'POST',
    '/bulk',
    '/associations/bulk',
    { organizationId: LENDER_ORG, deviceIds: [DEVICE] },
    201,
    BULK_CREATED,
    lender.bulkCreate,
  ],
  ['DELETE', '/bulk', '/associations/bulk', { ids: [ASSOCIATION_ID] }, 200, BULK_DELETED, lender.bulkDelete],
  [
    'DELETE',
    `/${ASSOCIATION_ID}`,
    `/associations/${ASSOCIATION_ID}`,
    undefined,
    200,
    ASSOCIATION,
    lender.deleteById,
  ],
] as const;

const plugin =
  backend && manifestModule
    ? {
        manifest: manifestModule.lenderDeviceAssociationsManifest,
        moduleClass: backend.LenderDeviceAssociationsModule,
        serviceClass: backend.LenderDeviceAssociationsService,
        publicRoutes: [],
      }
    : undefined;

const pluginSource = join(__dirname, '../../../../../packages/plugins/lender-device-associations/package.json');

it.skipIf(!existsSync(pluginSource))('loads the lender plugin when the workspace holds its package', () => {
  expect(backend).toBeDefined();
  expect(manifestModule).toBeDefined();
});

describe.skipIf(!backend || !manifestModule)('the admin lender paths as aliases of the lender plugin (HTTP)', () => {
  const harness = usePathAliasHttpHarness({
    plugin,
    service: lender,
    staffOrganizationId: ADMIN_ORG,
    pluginConfig: { adminOrganizationId: ADMIN_ORG },
    hostProviders: [
      { provide: PLUGIN_SCHEMA_DB, useValue: {} },
      { provide: PLUGIN_EMAIL, useValue: { send: vi.fn() } },
    ],
    defaultRoleKeys: [READ, CREATE, DELETE],
  });
  const { keyOf, recordHit, resolveEffectivePermissions } = harness;

  function call(method: 'GET' | 'POST' | 'DELETE', path: string, body?: object) {
    const pending = { GET: request(harness.server).get, POST: request(harness.server).post, DELETE: request(harness.server).delete }[method](
      path,
    );
    return body ? pending.send(body) : pending;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    lender.listAll.mockResolvedValue([LIST_ITEM]);
    lender.listLenderOrganizations.mockResolvedValue([ORGANIZATION]);
    lender.create.mockResolvedValue(ASSOCIATION);
    lender.bulkCreate.mockResolvedValue(BULK_CREATED);
    lender.bulkDelete.mockResolvedValue(BULK_DELETED);
    lender.deleteById.mockResolvedValue(ASSOCIATION);
  });

  it('builds the routes of the plugin with no problem', () => {
    expect(harness.report.problems).toEqual([]);
  });

  it('declares one alias below the admin root for each old route, with the method of its target', () => {
    const declared = (manifestModule?.lenderDeviceAssociationsManifest.pathAliases ?? [])
      .filter(({ from }) => from.startsWith(OLD_ROOT))
      .map(({ method, from, to }) => `${method} ${from.slice(OLD_ROOT.length)} -> ${to.slice(NEW_ROOT.length)}`);

    expect(declared.sort()).toEqual(
      [
        'GET  -> /associations',
        'GET /lender-organizations -> /organizations',
        'POST  -> /associations',
        'POST /bulk -> /associations/bulk',
        'DELETE /bulk -> /associations/bulk',
        'DELETE /:id -> /associations/:id',
      ].sort(),
    );
  });

  it('serves the old list path with the flat rows of the plugin and the alias headers', async () => {
    keyOf(ADMIN_ORG);

    const response = await request(harness.server).get(OLD_ROOT).set('x-api-key', 'k1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual([LIST_ITEM]);
    expect(response.body[0]).not.toHaveProperty('device');
    expect(response.headers.deprecation).toBe(`@${Date.parse('2026-11-19T00:00:00Z') / 1000}`);
    expect(response.headers.sunset).toBe('Wed, 19 May 2027 00:00:00 GMT');
    expect(response.headers.link).toBe(`<${NEW_ROOT}/associations>; rel="successor-version"`);
    expect(recordHit.mock.calls).toEqual([
      [{ pluginId: PLUGIN_ID, domain: PLUGIN_ID, method: 'GET', from: OLD_ROOT, status: 200 }],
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
      expect(onOldPath.headers.deprecation).toBe(`@${Date.parse('2026-11-19T00:00:00Z') / 1000}`);
      expect(onOldPath.headers.sunset).toBe('Wed, 19 May 2027 00:00:00 GMT');
      expect(onOldPath.headers.link).toBe(`<${NEW_ROOT}${newSuffix}>; rel="successor-version"`);
      expect(onNewPath.status).toBe(status);
      expect(onNewPath.headers.sunset).toBeUndefined();
      expect(onOldPath.text).toBe(onNewPath.text);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(Object.values(lender).filter((other) => other !== handler && other.mock.calls.length > 0)).toEqual([]);
    },
  );

  it('sends DELETE on the old bulk path to the bulk handler and DELETE on an id to the single handler', async () => {
    keyOf(ADMIN_ORG);

    await request(harness.server)
      .delete(`${OLD_ROOT}/bulk`)
      .send({ ids: [ASSOCIATION_ID] })
      .set('x-api-key', 'k1');
    await request(harness.server).delete(`${OLD_ROOT}/${ASSOCIATION_ID}`).set('x-api-key', 'k1');

    expect(lender.bulkDelete.mock.calls.map(([body]) => body)).toEqual([{ ids: [ASSOCIATION_ID] }]);
    expect(lender.deleteById.mock.calls.map(([id]) => id)).toEqual([ASSOCIATION_ID]);
  });

  it.each([
    [OLD_ROOT, `${OLD_ROOT}/${ASSOCIATION_ID}`],
    [`${NEW_ROOT}/associations`, `${NEW_ROOT}/associations/${ASSOCIATION_ID}`],
  ])('refuses the delete of a key that holds read and not delete on %s', async (list, one) => {
    keyOf(ADMIN_ORG, { roleKeys: [READ] });

    const listed = await request(harness.server).get(list).set('x-api-key', 'k1');
    const deleted = await request(harness.server).delete(one).set('x-api-key', 'k1');

    expect(listed.status).toBe(200);
    expect(deleted.status).toBe(403);
    expect(deleted.body.message).toBe(NO_PERMISSION);
    expect(lender.deleteById).not.toHaveBeenCalled();
  });

  it('reads through the plugin route with a key that the operator audience granted and a role that holds read', async () => {
    keyOf(ADMIN_ORG, { roleKeys: [READ], operatorScopeGranted: true });

    const response = await request(harness.server).get(`${NEW_ROOT}/associations`).set('x-api-key', 'k1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual([LIST_ITEM]);
    expect(resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', { operatorAudience: true });
  });

  it.each([OLD_ROOT, `${NEW_ROOT}/associations`])('refuses the same key with no operator scope grant on %s', async (path) => {
    keyOf(ADMIN_ORG, { roleKeys: [READ], operatorScopeGranted: false });

    const response = await request(harness.server).get(path).set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(NO_PERMISSION);
    expect(resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', { operatorAudience: false });
    expect(lender.listAll).not.toHaveBeenCalled();
  });

  it.each(ROUTES)(
    'refuses a key of another organization on the old path %s "%s" with 403, and still sets the alias headers',
    async (method, oldSuffix, _newSuffix, body, _status, _expected, handler) => {
      keyOf(OTHER_ORG);

      const response = await call(method, `${OLD_ROOT}${oldSuffix}`, body).set('x-api-key', 'k1');

      expect(response.status).toBe(403);
      expect(response.body.message).toBe('This action is restricted to the instance operator');
      expect(response.headers.deprecation).toBeDefined();
      expect(response.headers.sunset).toBe('Wed, 19 May 2027 00:00:00 GMT');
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
