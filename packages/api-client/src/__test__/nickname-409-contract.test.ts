import { isAppRoute } from '@ts-rest/core';
import { describe, expect, it } from 'vitest';
import { contract, NAME_WRITING_MAINTENANCE_GATED_ROUTES } from '../contract/index';
import { conflictSchemaOf } from '../contract/maintenance-gate';
import {
  DEPLOYMENT_NICKNAME_409_DESCRIPTION,
  MAINTENANCE_WINDOW_OR_NICKNAME_409_DESCRIPTION,
} from '../contract/responses';

// Customer routes whose handler writes a deployment nickname, so the per-organization active-nickname index can answer 409.
const NICKNAME_WRITING_ROUTES = ['updateDeploymentNickname', ...NAME_WRITING_MAINTENANCE_GATED_ROUTES] as const;

const conflictSchema = (route: Parameters<typeof conflictSchemaOf>[0]) => conflictSchemaOf(route) ?? null;

describe('customer routes that write a deployment nickname declare the nickname 409', () => {
  it.each(NICKNAME_WRITING_ROUTES)('%s declares a 409 that names the deployment-name conflict', (key) => {
    const route = contract[key];
    expect(isAppRoute(route)).toBe(true);
    const schema = conflictSchema(route);
    expect(schema).not.toBeNull();
    expect(schema?.safeParse({ statusCode: 409, message: 'taken' }).success).toBe(true);
    expect(schema?.safeParse({}).success).toBe(false);
    expect(schema?.description).toMatch(/active deployment with that name/);
  });

  it('documents the rename 409 on its own, not through the maintenance description', () => {
    expect(conflictSchema(contract.updateDeploymentNickname)?.description).toBe(DEPLOYMENT_NICKNAME_409_DESCRIPTION);
    expect(DEPLOYMENT_NICKNAME_409_DESCRIPTION).not.toBe(MAINTENANCE_WINDOW_OR_NICKNAME_409_DESCRIPTION);
  });
});
