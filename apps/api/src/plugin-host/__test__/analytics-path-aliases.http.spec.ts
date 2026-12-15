// proves over HTTP that the old analytics paths reach the operator handlers for an API key
// that holds the key of the action, under a bound staff policy. The service and the role resolver are fakes. Skips with no plugin.
import type { PluginManifest } from '@hydrahost/plugin-sdk';
import type { Type } from '@nestjs/common';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadInstalledPlugin, usePathAliasHttpHarness } from './path-alias-http-harness';

const ANALYTICS = '@hydrahost/plugin-analytics';

const backend = loadInstalledPlugin<{ AnalyticsModule: Type<unknown>; AnalyticsService: Type<unknown> }>(
  `${ANALYTICS}/backend`,
);
const manifestModule = loadInstalledPlugin<{ analyticsManifest: PluginManifest }>(ANALYTICS);

const ADMIN_ORG = 'org-admin';
const OTHER_ORG = 'org-tenant';
const SUPPLIER = 'org-supplier';
const OLD_ROOT = `/api/v1/admin/analytics/${SUPPLIER}/rental-invoices`;
const NEW_ROOT = `/api/v1/plugins/analytics/operator/organizations/${SUPPLIER}/rental-invoices`;
const SUMMARY = { totalRevenue: 10, invoiceCount: 1, paidCount: 1, pendingCount: 0 };
const PAGE = { data: [], meta: { page: 1, pageSize: 20, totalItems: 0, totalPages: 0 } };
const READ = 'admin.analytics:read';
const EXPORT = 'admin.analytics:export';
const NO_PERMISSION = 'You do not have permission to perform this action';

const analytics = {
  getRentalInvoices: vi.fn(),
  getRentalInvoicesPaginated: vi.fn(),
  getRentalInvoicesSummary: vi.fn(),
  exportRentalInvoicesCsv: vi.fn(),
};

const plugin =
  backend && manifestModule
    ? {
        manifest: manifestModule.analyticsManifest,
        moduleClass: backend.AnalyticsModule,
        serviceClass: backend.AnalyticsService,
        publicRoutes: [],
      }
    : undefined;

describe.skipIf(!backend || !manifestModule)('the admin analytics paths as aliases of the analytics plugin (HTTP)', () => {
  const harness = usePathAliasHttpHarness({
    plugin,
    service: analytics,
    staffOrganizationId: ADMIN_ORG,
    pluginConfig: { adminOrganizationId: ADMIN_ORG },
    defaultRoleKeys: [READ, EXPORT],
  });
  const { keyOf, recordHit, resolveEffectivePermissions } = harness;

  beforeEach(() => {
    vi.clearAllMocks();
    analytics.getRentalInvoices.mockResolvedValue({ invoices: [], truncated: false });
    analytics.getRentalInvoicesPaginated.mockResolvedValue(PAGE);
    analytics.getRentalInvoicesSummary.mockResolvedValue(SUMMARY);
    analytics.exportRentalInvoicesCsv.mockResolvedValue({ csv: 'Invoice Number\n', truncated: true });
  });

  it('builds the routes of the plugin with no problem', () => {
    expect(harness.report.problems).toEqual([]);
  });

  it('serves an old path from the plugin handler for a key of the admin organization, with the alias headers', async () => {
    keyOf(ADMIN_ORG);

    const response = await request(harness.server)
      .get(`${OLD_ROOT}/summary?startDate=2026-10-01&endDate=2026-10-31`)
      .set('x-api-key', 'k1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(SUMMARY);
    expect(analytics.getRentalInvoicesSummary).toHaveBeenCalledWith(SUPPLIER, '2026-10-01', '2026-10-31');
    expect(response.headers.deprecation).toBe(`@${Date.parse('2026-11-19T00:00:00Z') / 1000}`);
    expect(response.headers.sunset).toBe('Wed, 19 May 2027 00:00:00 GMT');
    expect(response.headers.link).toBe(`<${NEW_ROOT}/summary>; rel="successor-version"`);
    expect(recordHit.mock.calls).toEqual([
      [
        {
          pluginId: 'analytics',
          domain: 'analytics',
          method: 'GET',
          from: '/api/v1/admin/analytics/:organizationId/rental-invoices/summary',
          status: 200,
        },
      ],
    ]);
  });

  it.each([
    ['', analytics.getRentalInvoices],
    ['/paginated', analytics.getRentalInvoicesPaginated],
    ['/summary', analytics.getRentalInvoicesSummary],
    ['/export', analytics.exportRentalInvoicesCsv],
  ])('reaches the handler of the old path "%s" as of its new path', async (suffix, method) => {
    keyOf(ADMIN_ORG);

    const onOldPath = await request(harness.server).get(`${OLD_ROOT}${suffix}`).set('x-api-key', 'k1');
    const onNewPath = await request(harness.server).get(`${NEW_ROOT}${suffix}`).set('x-api-key', 'k1');

    expect(onOldPath.status).toBe(200);
    expect(onOldPath.headers.sunset).toBe('Wed, 19 May 2027 00:00:00 GMT');
    expect(onNewPath.status).toBe(200);
    expect(onNewPath.headers.sunset).toBeUndefined();
    expect(onOldPath.text).toBe(onNewPath.text);
    expect(method).toHaveBeenCalledTimes(2);
    expect(method.mock.calls[0][0]).toBe(SUPPLIER);
  });

  it('keeps the truncation header of the export on the old path', async () => {
    keyOf(ADMIN_ORG);

    const response = await request(harness.server).get(`${OLD_ROOT}/export`).set('x-api-key', 'k1');

    expect(response.headers['x-truncated']).toBe('true');
    expect(response.text).toBe('Invoice Number\n');
  });

  it('refuses a key of another organization on an old path with 403, and still sets the alias headers', async () => {
    keyOf(OTHER_ORG);

    const response = await request(harness.server).get(`${OLD_ROOT}/summary`).set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).toBe('This action is restricted to the instance operator');
    expect(response.headers.deprecation).toBeDefined();
    expect(response.headers.sunset).toBe('Wed, 19 May 2027 00:00:00 GMT');
    expect(analytics.getRentalInvoicesSummary).not.toHaveBeenCalled();
  });

  it.each([OLD_ROOT, NEW_ROOT])('refuses the export of a key that holds read and not export on %s', async (root) => {
    keyOf(ADMIN_ORG, { roleKeys: [READ] });

    const summary = await request(harness.server).get(`${root}/summary`).set('x-api-key', 'k1');
    const exported = await request(harness.server).get(`${root}/export`).set('x-api-key', 'k1');

    expect(summary.status).toBe(200);
    expect(exported.status).toBe(403);
    expect(exported.body.message).toBe(NO_PERMISSION);
    expect(analytics.exportRentalInvoicesCsv).not.toHaveBeenCalled();
  });

  it('reads through the plugin route with a key that the operator audience granted and a role that holds read', async () => {
    keyOf(ADMIN_ORG, { roleKeys: [READ], operatorScopeGranted: true });

    const response = await request(harness.server).get(`${NEW_ROOT}/summary`).set('x-api-key', 'k1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(SUMMARY);
    expect(resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', { operatorAudience: true });
  });

  it.each([OLD_ROOT, NEW_ROOT])('refuses the same key with no operator scope grant on %s', async (root) => {
    keyOf(ADMIN_ORG, { roleKeys: [READ], operatorScopeGranted: false });

    const response = await request(harness.server).get(`${root}/summary`).set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(NO_PERMISSION);
    expect(resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', { operatorAudience: false });
    expect(analytics.getRentalInvoicesSummary).not.toHaveBeenCalled();
  });

  it('refuses a call with no credential on an old path with 401', async () => {
    const response = await request(harness.server).get(`${OLD_ROOT}/summary`);

    expect(response.status).toBe(401);
    expect(analytics.getRentalInvoicesSummary).not.toHaveBeenCalled();
  });
});
