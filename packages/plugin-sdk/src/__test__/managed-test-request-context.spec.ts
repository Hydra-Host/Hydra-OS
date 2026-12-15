// proves that the managed spec context refuses what the hub refuses under a bound staff policy
import { ForbiddenException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { createManagedTestRequestContext, requireOperatorPermission } from '../nest';

const ADMIN_ORG = 'org-admin';
const NOT_OPERATOR = new ForbiddenException('This action is restricted to the instance operator');
const NO_PERMISSION = new ForbiddenException('You do not have permission to perform this action');

describe('createManagedTestRequestContext', () => {
  it('passes a session in the operator audience that holds the permission', () => {
    const ctx = createManagedTestRequestContext({ isOperatorAudience: true, permissions: new Set(['device:read']) });

    expect(() => requireOperatorPermission(ctx, 'device', 'read', ADMIN_ORG)).not.toThrow();
  });

  it('refuses a session outside the operator audience, also one of the admin organization', () => {
    const ctx = createManagedTestRequestContext({ organizationId: ADMIN_ORG, permissions: new Set(['device:read']) });

    expect(() => ctx.requireOperator({ adminOrganizationId: ADMIN_ORG })).toThrow(NOT_OPERATOR);
    expect(() => ctx.requireOperator({ adminOrganizationId: ADMIN_ORG })).toThrow(ForbiddenException);
  });

  it('passes an api key of the admin organization that holds the permission', () => {
    const ctx = createManagedTestRequestContext({
      authType: 'api-key',
      organizationId: ADMIN_ORG,
      permissions: new Set(['device:read']),
    });

    expect(() => requireOperatorPermission(ctx, 'device', 'read', ADMIN_ORG)).not.toThrow();
  });

  it('refuses an api key of another organization, also one that holds the permission', () => {
    const ctx = createManagedTestRequestContext({
      authType: 'api-key',
      organizationId: 'org-tenant',
      permissions: new Set(['device:read']),
    });

    expect(() => requireOperatorPermission(ctx, 'device', 'read', ADMIN_ORG)).toThrow(NOT_OPERATOR);
  });

  it('refuses an api key when no admin organization is named', () => {
    const ctx = createManagedTestRequestContext({ authType: 'api-key', organizationId: '' });

    expect(() => ctx.requireOperator({ adminOrganizationId: '' })).toThrow(NOT_OPERATOR);
    expect(() => ctx.requireOperator()).toThrow(NOT_OPERATOR);
  });

  it('refuses an api key of the admin organization without the permission', () => {
    const ctx = createManagedTestRequestContext({
      authType: 'api-key',
      organizationId: ADMIN_ORG,
      permissions: new Set(['device:read']),
    });

    expect(() => requireOperatorPermission(ctx, 'device', 'update', ADMIN_ORG)).toThrow(NO_PERMISSION);
    expect(() => ctx.requirePermission('device', 'update')).toThrow(ForbiddenException);
  });

  it('lets an override replace a rule', () => {
    const requireOperator = vi.fn();
    const ctx = createManagedTestRequestContext({ requireOperator });

    ctx.requireOperator({ adminOrganizationId: ADMIN_ORG });

    expect(requireOperator).toHaveBeenCalledExactlyOnceWith({ adminOrganizationId: ADMIN_ORG });
  });
});
