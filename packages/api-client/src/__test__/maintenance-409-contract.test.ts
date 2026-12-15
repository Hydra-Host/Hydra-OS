import { isAppRoute, type AppRoute } from '@ts-rest/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { contract, MAINTENANCE_GATED_ROUTES, NAME_WRITING_MAINTENANCE_GATED_ROUTES } from '../contract/index';
import {
  conflictSchemaOf,
  isMaintenance409Description,
  maintenance409DescriptionFor,
  MAINTENANCE_GATED_JOB_TYPES,
  maintenanceGatedActions,
  RESCUE_MODE_MAINTENANCE_GATE,
} from '../contract/maintenance-gate';

function maintenance409(route: AppRoute): z.ZodTypeAny | null {
  const schema = conflictSchemaOf(route);
  return schema && isMaintenance409Description(schema.description) ? schema : null;
}

describe('maintenance-gated customer routes declare 409', () => {
  const gated = new Set(Object.keys(MAINTENANCE_GATED_ROUTES));
  const routes = Object.entries(contract).flatMap(
    ([key, route]): Array<[string, AppRoute]> => (isAppRoute(route) ? [[key, route]] : []),
  );

  it.each(routes)('%s declares the maintenance 409 only when it is listed as gated', (key, route) => {
    const schema = maintenance409(route);
    expect(schema !== null).toBe(gated.has(key));
    if (!schema) return;
    expect(schema.safeParse({ statusCode: 409, message: 'This data center is under maintenance' }).success).toBe(true);
    expect(schema.safeParse({}).success).toBe(false);
    expect(route.responses).not.toHaveProperty('503');
  });

  it('annotates every gated job type plus customer rescue mode', () => {
    expect(maintenanceGatedActions(MAINTENANCE_GATED_ROUTES)).toEqual(
      new Set([...MAINTENANCE_GATED_JOB_TYPES, RESCUE_MODE_MAINTENANCE_GATE]),
    );
  });

  it('adds the deployment-name clause only to the gated routes that write a deployment name', () => {
    for (const key of gated) {
      const route = contract[key as keyof typeof contract];
      if (!isAppRoute(route)) continue;
      const writesName = NAME_WRITING_MAINTENANCE_GATED_ROUTES.has(key as keyof typeof MAINTENANCE_GATED_ROUTES);
      expect([key, conflictSchemaOf(route)?.description]).toEqual([key, maintenance409DescriptionFor(writesName)]);
    }
  });

  it('leaves customer deprovision ungated so end-rental stays open inside a maintenance window: its 409 is the in-flight refusal', () => {
    expect(maintenance409(contract.deprovisionDeployment)).toBeNull();
  });
});
