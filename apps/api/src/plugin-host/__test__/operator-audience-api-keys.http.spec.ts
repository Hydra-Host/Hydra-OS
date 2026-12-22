// proves over HTTP which callers the operator route audience accepts on the real hydra-infra regions routes.
// Real guards and service under a bound staff policy; only the database client is a fake.
import {
  PLUGIN_DEVICE_OPS_REQUESTS,
  PLUGIN_DEVICE_TELEMETRY,
  PLUGIN_LIVE_OS_SETTINGS,
  PLUGIN_DHCP_REQUESTS,
  PLUGIN_IPAM_PROVISIONING,
  PLUGIN_LIFECYCLE_REQUESTS,
  PLUGIN_NETPLAN_PUBLISHER,
  PLUGIN_SERVER_DIAGNOSTICS,
  type PluginManifest,
} from '@hydrahost/plugin-sdk';
import type { Type } from '@nestjs/common';
import type * as ActiveRecord from '@repo/active-record';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadInstalledPlugin, usePathAliasHttpHarness } from './path-alias-http-harness';

const HYDRA_INFRA = '@hydrahost/plugin-hydra-infra';

// the plugin loads its own CommonJS copy of the registry, so the fake client goes to that copy
const activeRecord = loadInstalledPlugin<typeof ActiveRecord>('@repo/active-record');
const backend = loadInstalledPlugin<{ HydraInfraModule: Type<unknown> }>(`${HYDRA_INFRA}/backend`);
const manifestModule = loadInstalledPlugin<{ hydraInfraManifest: PluginManifest }>(HYDRA_INFRA);

const STAFF_ORG = 'org-staff';
const CUSTOMER_ORG = 'org-customer';
const REGIONS = '/api/v1/plugins/hydra-infra/regions';
const REGION = `${REGIONS}/11111111-1111-4111-8111-111111111111`;
const READ_KEY = 'admin.regions:read';
const OPERATOR_REFUSAL = 'Operator access required';
const NO_PERMISSION = 'You do not have permission to perform this action';

const findMany = vi.fn();
const count = vi.fn();

const plugin =
  backend && manifestModule
    ? {
        manifest: manifestModule.hydraInfraManifest,
        moduleClass: backend.HydraInfraModule,
        publicRoutes: [],
      }
    : undefined;

describe.skipIf(!plugin || !activeRecord)('the operator route audience for API keys of the staff organization (HTTP)', () => {
  const harness = usePathAliasHttpHarness({
    plugin,
    staffOrganizationId: STAFF_ORG,
    pluginConfig: { adminOrganizationId: STAFF_ORG },
    defaultRoleKeys: [READ_KEY],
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
  });
  const { keyOf, invalidKey, sessionOf } = harness;
  const list = () => request(harness.server).get(REGIONS);

  beforeEach(() => {
    vi.clearAllMocks();
    findMany.mockResolvedValue([]);
    count.mockResolvedValue(0);
    activeRecord?.ActiveRecordRegistry.configureForTest({ region: { findMany, count } }, null);
  });

  it('builds the routes of the plugin with the operator audience and no problem', () => {
    expect(harness.report.problems).toEqual([]);
    expect(harness.report.routes.length).toBeGreaterThan(0);
    expect(harness.report.routes.map((route) => route.audience)).toEqual(harness.report.routes.map(() => 'operator'));
  });

  it('passes a granted key of the staff organization that holds the key of the action', async () => {
    keyOf(STAFF_ORG, { operatorScopeGranted: true });

    const response = await list().set('x-api-key', 'k1');

    expect(response.status).toBe(200);
    expect(response.body.data).toEqual([]);
    expect(harness.resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', {
      operatorAudience: true,
    });
  });

  it('refuses a granted key whose role holds no key for the action with 403 from the gate, after the audience', async () => {
    keyOf(STAFF_ORG, { roleKeys: ['admin.racks:read'] });

    const response = await list().set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(NO_PERMISSION);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('keeps an ungranted key of a customer organization out', async () => {
    keyOf(CUSTOMER_ORG, { operatorScopeGranted: false });

    const response = await list().set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(OPERATOR_REFUSAL);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('keeps a customer key out even when the grant is true', async () => {
    keyOf(CUSTOMER_ORG, { operatorScopeGranted: true });

    const response = await list().set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(OPERATOR_REFUSAL);
  });

  it('refuses a key of the staff organization whose grant was removed with the audience message', async () => {
    keyOf(STAFF_ORG, { operatorScopeGranted: false });

    const response = await list().set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(OPERATOR_REFUSAL);
    expect(harness.resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', {
      operatorAudience: false,
    });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('refuses a granted key of a banned owner before any audience check', async () => {
    keyOf(STAFF_ORG, { ownerBanned: true });

    const response = await list().set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).not.toBe(OPERATOR_REFUSAL);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('refuses an expired or revoked key with 401', async () => {
    invalidKey();

    const response = await list().set('x-api-key', 'k1');

    expect(response.status).toBe(401);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('refuses a call with no credential with 401', async () => {
    const response = await list();

    expect(response.status).toBe(401);
  });

  it('refuses a customer session', async () => {
    const { headers } = sessionOf(CUSTOMER_ORG);

    const response = await list().set(headers);

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(OPERATOR_REFUSAL);
  });

  it('refuses a session of the staff organization that is not staff, such as a password session', async () => {
    const { headers } = sessionOf(STAFF_ORG, { staff: false });

    const response = await list().set(headers);

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(OPERATOR_REFUSAL);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('still passes a staff session that holds the key', async () => {
    const { headers } = sessionOf(STAFF_ORG, { staff: true });

    const response = await list().set(headers);

    expect(response.status).toBe(200);
  });

  it('still refuses a staff session whose role holds another operator key but not this one, with the gate message', async () => {
    const { headers } = sessionOf(STAFF_ORG, { staff: true, roleKeys: ['admin.racks:read'] });

    const response = await list().set(headers);

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(NO_PERMISSION);
  });

  it('refuses a session of the staff organization whose role holds no operator-scope key, with the audience message', async () => {
    const { headers } = sessionOf(STAFF_ORG, { staff: true, roleKeys: [] });

    const response = await list().set(headers);

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(OPERATOR_REFUSAL);
    expect(findMany).not.toHaveBeenCalled();
  });

  it('passes the audience for a granted key on a destructive regions route and leaves the key of the action to the gate', async () => {
    keyOf(STAFF_ORG);

    const response = await request(harness.server).delete(REGION).set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(NO_PERMISSION);
  });
});
