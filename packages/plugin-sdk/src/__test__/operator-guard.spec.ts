import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { PluginOperatorGuard, requireOperatorPermission } from '../operator-guard';
import type { PluginOperatorPolicy, PluginRequestContext } from '../request-context';
import { createTestRequestContext } from '../testing';

/** Stand-in for HostPluginRequestContext.requireOperator; host spec covers the real impl. */
function applyRequireOperator(
  ctx: Pick<PluginRequestContext, 'isInstanceOperator' | 'organizationId'>,
  policy?: PluginOperatorPolicy,
): void {
  if (ctx.isInstanceOperator) return;
  const adminOrganizationId = policy?.adminOrganizationId ?? '';
  if (adminOrganizationId !== '' && ctx.organizationId === adminOrganizationId) return;
  throw new ForbiddenException('This action is restricted to the instance operator');
}

function makeCtx(
  overrides: Partial<Pick<PluginRequestContext, 'isInstanceOperator' | 'organizationId'>> = {},
): PluginRequestContext {
  const ctx = createTestRequestContext({ organizationId: 'other-org', ...overrides });
  ctx.requireOperator = (policy?: PluginOperatorPolicy) => applyRequireOperator(ctx, policy);
  return ctx;
}

describe('PluginOperatorGuard', () => {
  it('allows instance operators', () => {
    const guard = new PluginOperatorGuard(makeCtx({ isInstanceOperator: true }), 'admin-org');
    expect(guard.canActivate()).toBe(true);
  });

  it('allows the configured admin organization when the token is set and matches', () => {
    const guard = new PluginOperatorGuard(makeCtx({ organizationId: 'admin-org' }), 'admin-org');
    expect(guard.canActivate()).toBe(true);
  });

  it('rejects when neither grant applies', () => {
    const guard = new PluginOperatorGuard(makeCtx({ organizationId: 'tenant-org' }), 'admin-org');
    expect(() => guard.canActivate()).toThrow(ForbiddenException);
  });

  it('rejects when adminOrganizationId is empty even if the caller org id is empty', () => {
    const guard = new PluginOperatorGuard(makeCtx({ organizationId: '' }), '');
    expect(() => guard.canActivate()).toThrow(ForbiddenException);
  });

  it('rejects when the admin-org token is omitted (operator-hub policy)', () => {
    const guard = new PluginOperatorGuard(makeCtx({ organizationId: 'admin-org' }));
    expect(() => guard.canActivate()).toThrow(ForbiddenException);
  });

  it('fails closed when request identity is unavailable', () => {
    const ctx = makeCtx();
    Object.defineProperty(ctx, 'isInstanceOperator', {
      get() {
        throw new UnauthorizedException('Identity context is missing');
      },
    });
    ctx.requireOperator = (policy?: PluginOperatorPolicy) => applyRequireOperator(ctx, policy);
    const guard = new PluginOperatorGuard(ctx, 'admin-org');
    expect(() => guard.canActivate()).toThrow(UnauthorizedException);
  });

  it('passes the injected admin org id through to requireOperator', () => {
    const ctx = makeCtx({ organizationId: 'admin-org' });
    const requireOperator = vi.fn();
    ctx.requireOperator = requireOperator;
    const guard = new PluginOperatorGuard(ctx, 'admin-org');
    expect(guard.canActivate()).toBe(true);
    expect(requireOperator).toHaveBeenCalledWith({ adminOrganizationId: 'admin-org' });
  });

  it('passes an empty admin org id when the token is omitted', () => {
    const ctx = makeCtx({ isInstanceOperator: true });
    const requireOperator = vi.fn();
    ctx.requireOperator = requireOperator;
    const guard = new PluginOperatorGuard(ctx);
    expect(guard.canActivate()).toBe(true);
    expect(requireOperator).toHaveBeenCalledWith({ adminOrganizationId: '' });
  });
});

describe('requireOperatorPermission', () => {
  function makeCaller(
    overrides: Partial<Pick<PluginRequestContext, 'isInstanceOperator' | 'organizationId' | 'authType'>>,
    held: string[],
  ) {
    const { authType = 'session', ...caller } = overrides;
    const requirePermission = vi.fn((resource: string, action: string) => {
      if (!held.includes(`${resource}:${action}`)) throw new ForbiddenException(`Missing ${resource}:${action}`);
    });
    return { ctx: { ...makeCtx(caller), authType, requirePermission }, requirePermission };
  }

  it('passes for a session of the operator audience that holds the permission', () => {
    const { ctx } = makeCaller({ isInstanceOperator: true }, ['admin.fleet:read']);

    expect(() => requireOperatorPermission(ctx, 'admin.fleet', 'read', 'admin-org')).not.toThrow();
  });

  it('refuses a session of the operator audience that does not hold the permission', () => {
    const { ctx } = makeCaller({ isInstanceOperator: true }, ['device:read']);

    expect(() => requireOperatorPermission(ctx, 'admin.fleet', 'read', 'admin-org')).toThrow('Missing admin.fleet:read');
  });

  it('passes for an API key of the admin organization that holds the permission', () => {
    const { ctx } = makeCaller({ authType: 'api-key', organizationId: 'admin-org' }, ['admin.fleet:read']);

    expect(() => requireOperatorPermission(ctx, 'admin.fleet', 'read', 'admin-org')).not.toThrow();
  });

  it('refuses an API key of the admin organization that does not hold the permission', () => {
    const { ctx } = makeCaller({ authType: 'api-key', organizationId: 'admin-org' }, ['device:read']);

    expect(() => requireOperatorPermission(ctx, 'admin.fleet', 'read', 'admin-org')).toThrow('Missing admin.fleet:read');
  });

  it('refuses an API key of another organization before the permission check', () => {
    const { ctx, requirePermission } = makeCaller({ authType: 'api-key', organizationId: 'tenant-org' }, [
      'admin.fleet:read',
    ]);

    expect(() => requireOperatorPermission(ctx, 'admin.fleet', 'read', 'admin-org')).toThrow(
      'This action is restricted to the instance operator',
    );
    expect(requirePermission).not.toHaveBeenCalled();
  });

  it('gives no API key the admin-organization grant when the admin organization is absent', () => {
    const { ctx, requirePermission } = makeCaller({ authType: 'api-key', organizationId: '' }, ['admin.fleet:read']);

    expect(() => requireOperatorPermission(ctx, 'admin.fleet', 'read')).toThrow(ForbiddenException);
    expect(requirePermission).not.toHaveBeenCalled();
  });
});
