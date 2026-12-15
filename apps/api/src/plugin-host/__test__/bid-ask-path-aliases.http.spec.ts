// proves over HTTP that the old bid-ask paths reach the operator handlers for an API key
// that holds the key of the action, under a bound staff policy. The service and the role resolver are fakes. Skips with no plugin.
import { PLUGIN_CONTRACTS, PLUGIN_RATE_LIMITER, type PluginManifest } from '@hydrahost/plugin-sdk';
import type { Type } from '@nestjs/common';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadInstalledPlugin, usePathAliasHttpHarness } from './path-alias-http-harness';

const BID_ASK = '@hydrahost/plugin-bid-ask';
const PLUGIN_ID = 'bid-ask';

const backend = loadInstalledPlugin<{ BidAskModule: Type<unknown>; BidAskService: Type<unknown> }>(`${BID_ASK}/backend`);
const manifestModule = loadInstalledPlugin<{ bidAskManifest: PluginManifest }>(BID_ASK);

const ADMIN_ORG = 'org-admin';
const OTHER_ORG = 'org-tenant';
const OLD_ROOT = '/api/v1/admin/bid-ask/offers';
const NEW_ROOT = '/api/v1/plugins/bid-ask/operator/offers';
const TENANT_DEMAND = '/api/v1/plugins/bid-ask/offers/demand';
const SUPPLIER_ORG = '3f0c2a1e-5b7d-4c8e-9a1f-2b3c4d5e6f70';
const OFFER_ID = 'c0ffee00-1234-4abc-8def-0123456789ab';
const FROM_DATE = '2026-12-01T00:00:00.000Z';
const TERM = { contractLengthInWeeks: 4, minNodes: 1, maxNodes: 2, buyerPricePerGpuHour: 2.5 };
const INVERTED_TERM = { ...TERM, minNodes: 3 };
const OFFER = { id: OFFER_ID, type: 'SUPPLIER', status: 'DRAFT', gpuModel: 'NVIDIA H100', gpuCount: 8 };
const OFFER_PAGE = { data: [OFFER], meta: { page: 1, pageSize: 10, totalItems: 1, totalPages: 1 } };
const SUPPLY_BODY = {
  organizationId: SUPPLIER_ORG,
  gpuModel: 'NVIDIA H100',
  gpuCount: 8,
  fromDate: FROM_DATE,
  contractTerms: [TERM],
};
const DEMAND_BODY = { ...SUPPLY_BODY, region: 'us-east' };
const READ = 'admin.bid-ask:read';
const CREATE = 'admin.bid-ask:create';
const UPDATE = 'admin.bid-ask:update';
const APPROVE = 'admin.bid-ask:approve';
const NO_PERMISSION = 'You do not have permission to perform this action';

const bidAsk = {
  listOperatorOffers: vi.fn(),
  getOperatorOffer: vi.fn(),
  createSupplyOffer: vi.fn(),
  createOperatorDemandOffer: vi.fn(),
  updateOffer: vi.fn(),
  approveOffer: vi.fn(),
  cancelOffer: vi.fn(),
  cancelOffers: vi.fn(),
  relistOffer: vi.fn(),
  createTenantDemandOffer: vi.fn(),
};

const ROUTES = [
  ['GET', '', undefined, 200, OFFER_PAGE, bidAsk.listOperatorOffers],
  ['GET', `/${OFFER_ID}`, undefined, 200, OFFER, bidAsk.getOperatorOffer],
  ['POST', '/supply', SUPPLY_BODY, 201, OFFER, bidAsk.createSupplyOffer],
  ['POST', '/demand', DEMAND_BODY, 201, OFFER, bidAsk.createOperatorDemandOffer],
  ['POST', '/bulk-cancel', { ids: [OFFER_ID] }, 200, { archived: 1, skipped: 0 }, bidAsk.cancelOffers],
  ['PATCH', `/${OFFER_ID}`, { gpuCount: 16 }, 200, OFFER, bidAsk.updateOffer],
  ['POST', `/${OFFER_ID}/approve`, {}, 200, OFFER, bidAsk.approveOffer],
  ['POST', `/${OFFER_ID}/cancel`, {}, 200, OFFER, bidAsk.cancelOffer],
  ['POST', `/${OFFER_ID}/relist`, {}, 200, OFFER, bidAsk.relistOffer],
] as const;

const plugin =
  backend && manifestModule
    ? {
        manifest: manifestModule.bidAskManifest,
        moduleClass: backend.BidAskModule,
        serviceClass: backend.BidAskService,
        publicRoutes: manifestModule.bidAskManifest.routePolicy?.public ?? [],
      }
    : undefined;

describe.skipIf(!backend || !manifestModule)('the admin bid-ask paths as aliases of the bid-ask plugin (HTTP)', () => {
  const harness = usePathAliasHttpHarness({
    plugin,
    service: bidAsk,
    staffOrganizationId: ADMIN_ORG,
    pluginConfig: { adminOrganizationId: ADMIN_ORG, trackerPortalId: '' },
    hostProviders: [
      {
        provide: PLUGIN_RATE_LIMITER,
        useValue: { consume: async () => ({ allowed: true, remaining: 1, retryAfterSeconds: 0 }) },
      },
      {
        provide: PLUGIN_CONTRACTS,
        useValue: { provider: () => undefined, get: () => undefined, all: () => [], choose: () => ({ status: 'off' }) },
      },
    ],
    defaultRoleKeys: [READ, CREATE, UPDATE, APPROVE],
  });
  const { keyOf, recordHit, resolveEffectivePermissions } = harness;

  function call(method: 'GET' | 'POST' | 'PATCH', path: string, body?: object) {
    const pending = { GET: request(harness.server).get, POST: request(harness.server).post, PATCH: request(harness.server).patch }[method](
      path,
    );
    return body ? pending.send(body) : pending;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    bidAsk.listOperatorOffers.mockResolvedValue(OFFER_PAGE);
    for (const handler of Object.values(bidAsk)) {
      if (handler !== bidAsk.listOperatorOffers) handler.mockResolvedValue(OFFER);
    }
    bidAsk.cancelOffers.mockResolvedValue({ archived: 1, skipped: 0 });
  });

  it('builds the routes of the plugin with no problem', () => {
    expect(harness.report.problems).toEqual([]);
  });

  it('declares one alias below the admin root for each old route, with the method of its target', () => {
    const declared = (manifestModule?.bidAskManifest.pathAliases ?? [])
      .filter(({ from }) => from.startsWith(OLD_ROOT))
      .map(({ method, from, to }) => `${method} ${from.slice(OLD_ROOT.length)} -> ${to.slice(NEW_ROOT.length)}`);

    expect(declared.sort()).toEqual(
      [
        'GET  -> ',
        'GET /:id -> /:id',
        'POST /supply -> /supply',
        'POST /demand -> /demand',
        'PATCH /:id -> /:id',
        'POST /:id/approve -> /:id/approve',
        'POST /:id/cancel -> /:id/cancel',
        'POST /:id/relist -> /:id/relist',
        'POST /bulk-cancel -> /bulk-cancel',
      ].sort(),
    );
  });

  it('serves the old list path with the page of the plugin, its query and the alias headers', async () => {
    keyOf(ADMIN_ORG);

    const response = await request(harness.server).get(`${OLD_ROOT}?status=DRAFT`).set('x-api-key', 'k1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(OFFER_PAGE);
    expect(bidAsk.listOperatorOffers.mock.calls).toEqual([[expect.objectContaining({ status: 'DRAFT' })]]);
    expect(response.headers.deprecation).toBe(`@${Date.parse('2026-11-19T00:00:00Z') / 1000}`);
    expect(response.headers.sunset).toBe('Wed, 19 May 2027 00:00:00 GMT');
    expect(response.headers.link).toBe(`<${NEW_ROOT}>; rel="successor-version"`);
    expect(recordHit.mock.calls).toEqual([
      [{ pluginId: PLUGIN_ID, domain: PLUGIN_ID, method: 'GET', from: OLD_ROOT, status: 200 }],
    ]);
  });

  it.each(ROUTES)(
    'reaches the handler of the old path %s "%s" as of its new path',
    async (method, suffix, body, status, expected, handler) => {
      keyOf(ADMIN_ORG);

      const onOldPath = await call(method, `${OLD_ROOT}${suffix}`, body).set('x-api-key', 'k1');
      const onNewPath = await call(method, `${NEW_ROOT}${suffix}`, body).set('x-api-key', 'k1');

      expect(onOldPath.status).toBe(status);
      expect(onOldPath.body).toEqual(expected);
      expect(onOldPath.headers.deprecation).toBe(`@${Date.parse('2026-11-19T00:00:00Z') / 1000}`);
      expect(onOldPath.headers.sunset).toBe('Wed, 19 May 2027 00:00:00 GMT');
      expect(onOldPath.headers.link).toBe(`<${NEW_ROOT}${suffix}>; rel="successor-version"`);
      expect(onNewPath.status).toBe(status);
      expect(onNewPath.headers.sunset).toBeUndefined();
      expect(onOldPath.text).toBe(onNewPath.text);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(Object.values(bidAsk).filter((other) => other !== handler && other.mock.calls.length > 0)).toEqual([]);
    },
  );

  it('sends POST on the old supply path to the supply handler and POST on an id action to its own handler', async () => {
    keyOf(ADMIN_ORG);

    await request(harness.server).post(`${OLD_ROOT}/supply`).send(SUPPLY_BODY).set('x-api-key', 'k1');
    await request(harness.server).post(`${OLD_ROOT}/${OFFER_ID}/approve`).send({}).set('x-api-key', 'k1');

    expect(bidAsk.createSupplyOffer.mock.calls.map(([body]) => body)).toEqual([SUPPLY_BODY]);
    expect(bidAsk.approveOffer.mock.calls.map(([id]) => id)).toEqual([OFFER_ID]);
    expect(bidAsk.getOperatorOffer).not.toHaveBeenCalled();
  });

  it.each([OLD_ROOT, NEW_ROOT])(
    'answers 400 at maxNodes for a contract term with minNodes above maxNodes on %s/supply',
    async (root) => {
      keyOf(ADMIN_ORG);

      const response = await request(harness.server)
        .post(`${root}/supply`)
        .send({ ...SUPPLY_BODY, contractTerms: [INVERTED_TERM] })
        .set('x-api-key', 'k1');

      expect(response.status).toBe(400);
      expect(response.text).toContain('maxNodes must be >= minNodes');
      expect(bidAsk.createSupplyOffer).not.toHaveBeenCalled();
    },
  );

  it('answers 400 for the same contract term on the tenant demand route', async () => {
    keyOf(OTHER_ORG);
    const { organizationId: _organizationId, ...tenantDemand } = DEMAND_BODY;

    const accepted = await request(harness.server).post(TENANT_DEMAND).send(tenantDemand).set('x-api-key', 'k1');
    const refused = await request(harness.server)
      .post(TENANT_DEMAND)
      .send({ ...tenantDemand, contractTerms: [INVERTED_TERM] })
      .set('x-api-key', 'k1');

    expect(accepted.status).toBe(201);
    expect(refused.status).toBe(400);
    expect(refused.text).toContain('maxNodes must be >= minNodes');
    expect(bidAsk.createTenantDemandOffer).toHaveBeenCalledTimes(1);
  });

  it.each([OLD_ROOT, NEW_ROOT])('answers 400 for a negative contractLengthWeeks filter on %s', async (root) => {
    keyOf(ADMIN_ORG);

    const accepted = await request(harness.server).get(`${root}?contractLengthWeeks=0`).set('x-api-key', 'k1');
    const refused = await request(harness.server).get(`${root}?contractLengthWeeks=-1`).set('x-api-key', 'k1');

    expect(accepted.status).toBe(200);
    expect(refused.status).toBe(400);
    expect(refused.text).toContain('contractLengthWeeks');
    expect(bidAsk.listOperatorOffers).toHaveBeenCalledTimes(1);
  });

  it.each(ROUTES)(
    'refuses a key of another organization on the old path %s "%s" with 403, and still sets the alias headers',
    async (method, suffix, body, _status, _expected, handler) => {
      keyOf(OTHER_ORG);

      const response = await call(method, `${OLD_ROOT}${suffix}`, body).set('x-api-key', 'k1');

      expect(response.status).toBe(403);
      expect(response.body.message).toBe('This action is restricted to the instance operator');
      expect(response.headers.deprecation).toBeDefined();
      expect(response.headers.sunset).toBe('Wed, 19 May 2027 00:00:00 GMT');
      expect(response.headers.link).toContain('rel="successor-version"');
      expect(handler).not.toHaveBeenCalled();
    },
  );

  it.each([OLD_ROOT, NEW_ROOT])('refuses the approve of a key that holds read and not approve on %s', async (root) => {
    keyOf(ADMIN_ORG, { roleKeys: [READ] });

    const listed = await request(harness.server).get(root).set('x-api-key', 'k1');
    const approved = await request(harness.server).post(`${root}/${OFFER_ID}/approve`).send({}).set('x-api-key', 'k1');

    expect(listed.status).toBe(200);
    expect(approved.status).toBe(403);
    expect(approved.body.message).toBe(NO_PERMISSION);
    expect(bidAsk.approveOffer).not.toHaveBeenCalled();
  });

  it('reads through the plugin route with a key that the operator audience granted and a role that holds read', async () => {
    keyOf(ADMIN_ORG, { roleKeys: [READ], operatorScopeGranted: true });

    const response = await request(harness.server).get(NEW_ROOT).set('x-api-key', 'k1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual(OFFER_PAGE);
    expect(resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', { operatorAudience: true });
  });

  it.each([OLD_ROOT, NEW_ROOT])('refuses the same key with no operator scope grant on %s', async (path) => {
    keyOf(ADMIN_ORG, { roleKeys: [READ], operatorScopeGranted: false });

    const response = await request(harness.server).get(path).set('x-api-key', 'k1');

    expect(response.status).toBe(403);
    expect(response.body.message).toBe(NO_PERMISSION);
    expect(resolveEffectivePermissions).toHaveBeenCalledExactlyOnceWith('role-member', { operatorAudience: false });
    expect(bidAsk.listOperatorOffers).not.toHaveBeenCalled();
  });

  it.each(ROUTES)(
    'refuses a call with no credential on the old path %s "%s" with 401',
    async (method, suffix, body, _status, _expected, handler) => {
      const response = await call(method, `${OLD_ROOT}${suffix}`, body);

      expect(response.status).toBe(401);
      expect(handler).not.toHaveBeenCalled();
    },
  );
});
