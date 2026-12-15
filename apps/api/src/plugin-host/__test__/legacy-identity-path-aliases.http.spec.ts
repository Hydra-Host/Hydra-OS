// proves over HTTP that the old legacy-identity paths reach the operator handlers of the identity map
// plugin for an API key that holds the key of the domain. The service and the role resolver are fakes. Skips with no plugin.
import { PLUGIN_SCHEMA_DB, type PluginManifest } from '@hydrahost/plugin-sdk';
import { NotFoundException, type Type } from '@nestjs/common';
import request from 'supertest';
import { beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import { loadInstalledPlugin, usePathAliasHttpHarness } from './path-alias-http-harness';

const NETBOX_IDENTITY_MAP = '@hydrahost/plugin-netbox-identity-map';
const PLUGIN_ID = 'netbox-identity-map';
const DOMAIN = 'legacy-identity';

const backend = loadInstalledPlugin<{
  NetboxIdentityMapModule: Type<unknown>;
  LegacyIdentityService: Type<unknown>;
}>(`${NETBOX_IDENTITY_MAP}/backend`);
const manifestModule = loadInstalledPlugin<{ netboxIdentityMapManifest: PluginManifest }>(NETBOX_IDENTITY_MAP);

const ADMIN_ORG = 'org-admin';
const OTHER_ORG = 'org-tenant';
const OLD_ROOT = '/api/v1/admin/legacy-identity';
const NEW_ROOT = '/api/v1/plugins/netbox-identity-map/operator';
const ZONE = '3f0c2a1e-5b7d-4c8e-9a1f-2b3c4d5e6f70';
const ORGANIZATION = '9d8c7b6a-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
const DEVICE = '7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const OTHER_DEVICE = 'c0ffee00-1234-4abc-8def-0123456789ab';
const DEPRECATION = `@${Date.parse('2026-11-23T00:00:00Z') / 1000}`;
const SUNSET = 'Sun, 23 May 2027 00:00:00 GMT';
const READ = 'admin.legacy-identity:read';
const OTHER_DOMAIN_READ = 'admin.bid-ask:read';
const NO_PERMISSION = 'You do not have permission to perform this action';

const ZONE_IDENTITY = {
  zoneId: ZONE,
  organizationId: ORGANIZATION,
  legacyTenantId: 41,
  legacySiteId: 7,
  legacyLocationId: null,
};
const DEVICE_IDENTITY = { deviceId: DEVICE, legacyDeviceId: 9001, legacyRoleSlug: 'gpu-server' };
const ZONE_DEVICE_IDENTITIES = {
  data: [DEVICE_IDENTITY, { deviceId: OTHER_DEVICE, legacyDeviceId: null, legacyRoleSlug: null }],
  meta: { page: 1, pageSize: 20, totalItems: 2, totalPages: 1 },
};

const legacyIdentity = {
  getZoneIdentity: vi.fn(),
  listZoneDeviceIdentities: vi.fn(),
  getDeviceIdentity: vi.fn(),
};

const ROUTES: [pattern: string, suffix: string, expected: object, handler: Mock][] = [
  ['/zones/:zoneId', `/zones/${ZONE}`, ZONE_IDENTITY, legacyIdentity.getZoneIdentity],
  [
    '/zones/:zoneId/devices',
    `/zones/${ZONE}/devices`,
    ZONE_DEVICE_IDENTITIES,
    legacyIdentity.listZoneDeviceIdentities,
  ],
  ['/devices/:deviceId', `/devices/${DEVICE}`, DEVICE_IDENTITY, legacyIdentity.getDeviceIdentity],
];

const INVALID: [suffix: string][] = [
  ['/zones/not-a-uuid'],
  ['/zones/not-a-uuid/devices'],
  [`/zones/${ZONE}/devices?pageSize=101`],
  [`/zones/${ZONE}/devices?page=0`],
  ['/devices/not-a-uuid'],
];

const plugin =
  backend && manifestModule
    ? {
        manifest: manifestModule.netboxIdentityMapManifest,
        moduleClass: backend.NetboxIdentityMapModule,
        serviceClass: backend.LegacyIdentityService,
        publicRoutes: [],
      }
    : undefined;

describe.skipIf(!backend || !manifestModule)(
  'the admin legacy-identity paths as aliases of the netbox-identity-map plugin (HTTP)',
  () => {
    const harness = usePathAliasHttpHarness({
      plugin,
      service: legacyIdentity,
      staffOrganizationId: ADMIN_ORG,
      pluginConfig: { adminOrganizationId: ADMIN_ORG },
      hostProviders: [{ provide: PLUGIN_SCHEMA_DB, useValue: {} }],
      keyName: 'support tool',
      defaultRoleKeys: [READ],
    });
    const { keyOf, recordHit, resolveEffectivePermissions } = harness;

    beforeEach(() => {
      vi.clearAllMocks();
      legacyIdentity.getZoneIdentity.mockResolvedValue(ZONE_IDENTITY);
      legacyIdentity.listZoneDeviceIdentities.mockResolvedValue(ZONE_DEVICE_IDENTITIES);
      legacyIdentity.getDeviceIdentity.mockResolvedValue(DEVICE_IDENTITY);
    });

    it('builds the routes of the plugin with no problem', () => {
      expect(harness.report.problems).toEqual([]);
    });

    it('declares one GET alias for each old route, with the suffix of its target', () => {
      const declared = (manifestModule?.netboxIdentityMapManifest.pathAliases ?? []).map(
        ({ domain, method, from, to }) =>
          `${domain} ${method} ${from.slice(OLD_ROOT.length)} -> ${to.slice(NEW_ROOT.length)}`,
      );

      expect(declared.sort()).toEqual(
        ROUTES.map(([pattern]) => `${DOMAIN} GET ${pattern} -> ${pattern}`).sort(),
      );
    });

    it.each(ROUTES)(
      'serves the old path %s with the body of its new path and the alias headers',
      async (pattern, suffix, expected, handler) => {
        keyOf(ADMIN_ORG);

        const onOldPath = await request(harness.server).get(`${OLD_ROOT}${suffix}`).set('x-api-key', 'k1');
        const onNewPath = await request(harness.server).get(`${NEW_ROOT}${suffix}`).set('x-api-key', 'k1');

        expect(onOldPath.status).toBe(200);
        expect(onOldPath.body).toEqual(expected);
        expect(onOldPath.headers.deprecation).toBe(DEPRECATION);
        expect(onOldPath.headers.sunset).toBe(SUNSET);
        expect(onOldPath.headers.link).toBe(`<${NEW_ROOT}${suffix}>; rel="successor-version"`);
        expect(onNewPath.status).toBe(200);
        expect(onNewPath.headers.sunset).toBeUndefined();
        expect(onOldPath.text).toBe(onNewPath.text);
        expect(handler).toHaveBeenCalledTimes(2);
        expect(
          Object.values(legacyIdentity).filter((other) => other !== handler && other.mock.calls.length > 0),
        ).toEqual([]);
        expect(recordHit.mock.calls).toEqual([
          [{ pluginId: PLUGIN_ID, domain: DOMAIN, method: 'GET', from: `${OLD_ROOT}${pattern}`, status: 200 }],
        ]);
      },
    );

    it('hands the id of the old path to the zone read and to the device read', async () => {
      keyOf(ADMIN_ORG);

      await request(harness.server).get(`${OLD_ROOT}/zones/${ZONE}`).set('x-api-key', 'k1');
      await request(harness.server).get(`${OLD_ROOT}/devices/${DEVICE}`).set('x-api-key', 'k1');

      expect(legacyIdentity.getZoneIdentity.mock.calls).toEqual([[ZONE]]);
      expect(legacyIdentity.getDeviceIdentity.mock.calls).toEqual([[DEVICE]]);
    });

    it('hands the page and the page size of the old device list path to the handler', async () => {
      keyOf(ADMIN_ORG);

      await request(harness.server).get(`${OLD_ROOT}/zones/${ZONE}/devices`).set('x-api-key', 'k1');
      await request(harness.server).get(`${OLD_ROOT}/zones/${ZONE}/devices?pageSize=2&page=2`).set('x-api-key', 'k1');

      expect(legacyIdentity.listZoneDeviceIdentities.mock.calls).toEqual([
        [ZONE, { page: 1 }],
        [ZONE, { page: 2, pageSize: 2 }],
      ]);
    });

    it.each(ROUTES)(
      'answers 404 on the old path %s when the read finds no row',
      async (_pattern, suffix, _expected, handler) => {
        keyOf(ADMIN_ORG);
        handler.mockRejectedValue(new NotFoundException('Not found'));

        const response = await request(harness.server).get(`${OLD_ROOT}${suffix}`).set('x-api-key', 'k1');

        expect(response.status).toBe(404);
        expect(response.headers.sunset).toBe(SUNSET);
      },
    );

    it.each(INVALID)('answers 400 on the old path %s and runs no read', async (suffix) => {
      keyOf(ADMIN_ORG);

      const response = await request(harness.server).get(`${OLD_ROOT}${suffix}`).set('x-api-key', 'k1');

      expect(response.status).toBe(400);
      expect(Object.values(legacyIdentity).filter((handler) => handler.mock.calls.length > 0)).toEqual([]);
    });

    it.each([OLD_ROOT, NEW_ROOT])('refuses a key that holds the read key of another domain on %s', async (root) => {
      keyOf(ADMIN_ORG, { roleKeys: [OTHER_DOMAIN_READ] });

      const response = await request(harness.server).get(`${root}/zones/${ZONE}`).set('x-api-key', 'k1');

      expect(response.status).toBe(403);
      expect(response.body.message).toBe(NO_PERMISSION);
      expect(legacyIdentity.getZoneIdentity).not.toHaveBeenCalled();
    });

    it('reads through the plugin route with a key that the operator audience granted and a role that holds read', async () => {
      keyOf(ADMIN_ORG, { roleKeys: [READ], operatorScopeGranted: true });

      const response = await request(harness.server).get(`${NEW_ROOT}/zones/${ZONE}`).set('x-api-key', 'k1');

      expect(response.status).toBe(200);
      expect(response.body).toEqual(ZONE_IDENTITY);
      expect(resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', { operatorAudience: true });
    });

    it.each([`${OLD_ROOT}/zones/${ZONE}`, `${NEW_ROOT}/zones/${ZONE}`])('refuses the same key with no operator scope grant on %s', async (path) => {
      keyOf(ADMIN_ORG, { roleKeys: [READ], operatorScopeGranted: false });

      const response = await request(harness.server).get(path).set('x-api-key', 'k1');

      expect(response.status).toBe(403);
      expect(response.body.message).toBe(NO_PERMISSION);
      expect(resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', { operatorAudience: false });
      expect(legacyIdentity.getZoneIdentity).not.toHaveBeenCalled();
    });

    it.each(ROUTES)(
      'refuses a key of another organization on the old path %s with 403, and still sets the alias headers',
      async (_pattern, suffix, _expected, handler) => {
        keyOf(OTHER_ORG);

        const response = await request(harness.server).get(`${OLD_ROOT}${suffix}`).set('x-api-key', 'k1');

        expect(response.status).toBe(403);
        expect(response.body.message).toBe('This action is restricted to the instance operator');
        expect(response.headers.deprecation).toBe(DEPRECATION);
        expect(response.headers.sunset).toBe(SUNSET);
        expect(response.headers.link).toContain('rel="successor-version"');
        expect(handler).not.toHaveBeenCalled();
      },
    );

    it.each(ROUTES)(
      'refuses a call with no credential on the old path %s with 401',
      async (_pattern, suffix, _expected, handler) => {
        const response = await request(harness.server).get(`${OLD_ROOT}${suffix}`);

        expect(response.status).toBe(401);
        expect(handler).not.toHaveBeenCalled();
      },
    );
  },
);
