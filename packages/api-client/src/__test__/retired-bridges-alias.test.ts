// Pins the retired /bridges pair: both paths stay published, the canonical /zctrls pair is public, and
// each pair shares its schemas. The no-handler guard lives in apps/api public-route-handlers.spec.ts.
import type { AppRoute } from '@ts-rest/core';
import { describe, expect, it } from 'vitest';

import { dcimZctrlsRoutes } from '../contract/dcim-zctrls';
import { ZoneControllerResponseSchema, ZoneControllersQuerySchema } from '../schemas/dcim-zctrls';

const routes: Record<'getZctrls' | 'getZctrlById' | 'getBridges' | 'getBridgeById', AppRoute> = dcimZctrlsRoutes;

describe('retired /bridges aliases', () => {
  it('serves the canonical zone controller paths', () => {
    expect(routes.getZctrls.method).toBe('GET');
    expect(routes.getZctrls.path).toBe('/zctrls');
    expect(routes.getZctrlById.method).toBe('GET');
    expect(routes.getZctrlById.path).toBe('/zctrls/:zctrlId');
  });

  it('keeps the retired list path sharing the canonical query and response schemas', () => {
    const retired = routes.getBridges;
    const canonical = routes.getZctrls;

    expect(retired.path).toBe('/bridges');
    expect(retired.query).toBe(canonical.query);
    expect(retired.query).toBe(ZoneControllersQuerySchema);

    const retiredList = (retired.responses as Record<number, unknown>)[200] as {
      shape: { data: { element: unknown } };
    };
    const canonicalList = (canonical.responses as Record<number, unknown>)[200] as {
      shape: { data: { element: unknown } };
    };
    // each route builds its own paginated wrapper, so compare the item schema it wraps
    expect(retiredList.shape.data.element).toBe(canonicalList.shape.data.element);
    expect(retiredList.shape.data.element).toBe(ZoneControllerResponseSchema);
  });

  it('keeps the retired detail path sharing the canonical response schema', () => {
    const retired = routes.getBridgeById;
    const canonical = routes.getZctrlById;

    expect(retired.path).toBe('/bridges/:bridgeId');
    expect(canonical.path).toBe('/zctrls/:zctrlId');
    expect((retired.responses as Record<number, unknown>)[200]).toBe(
      (canonical.responses as Record<number, unknown>)[200],
    );
    expect((retired.responses as Record<number, unknown>)[200]).toBe(ZoneControllerResponseSchema);
  });

  it('keeps each path param spelled the way its path declares it', () => {
    expect(Object.keys(dcimZctrlsRoutes.getBridgeById.pathParams.shape)).toEqual(['bridgeId']);
    expect(Object.keys(dcimZctrlsRoutes.getZctrlById.pathParams.shape)).toEqual(['zctrlId']);
  });

  it('marks both retired entries deprecated in the flag, the summary and the description', () => {
    for (const route of [routes.getBridges, routes.getBridgeById]) {
      expect(route.deprecated).toBe(true);
      expect(route.summary).toMatch(/^Deprecated: /);
      expect(route.description).toMatch(/[Dd]eprecated/);
    }
  });

  // The replacement is served and published, so the notice may name it. Pin that positively: a
  // rewording has to re-decide this invariant, and the retired pair must stay flagged.
  it('points each deprecation notice at its published replacement', () => {
    expect(routes.getBridges.summary).toMatch(/use GET \/zctrls instead/i);
    expect(routes.getBridges.description).toMatch(/`GET \/zctrls`/);
    expect(routes.getBridges.description).not.toMatch(/upcoming release|once its handler ships/i);

    expect(routes.getBridgeById.summary).toMatch(/use GET \/zctrls\/:zctrlId instead/i);
    expect(routes.getBridgeById.description).toMatch(/`GET \/zctrls\/:zctrlId`/);
    expect(routes.getBridgeById.description).not.toMatch(/upcoming release|once its handler ships/i);
  });

  it('publishes both canonical entries and keeps both retired entries public', () => {
    for (const route of [routes.getZctrls, routes.getZctrlById, routes.getBridges, routes.getBridgeById]) {
      expect((route.metadata as { visibility?: string }).visibility).toBe('public');
    }
  });

  it('marks only the retired entries deprecated', () => {
    expect(routes.getZctrls.deprecated).toBeUndefined();
    expect(routes.getZctrlById.deprecated).toBeUndefined();
  });
});
