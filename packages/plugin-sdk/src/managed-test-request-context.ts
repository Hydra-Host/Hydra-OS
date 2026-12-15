import { ForbiddenException } from '@nestjs/common';

import type { PluginRequestContext } from './request-context';
import { createTestRequestContext } from './test-request-context';

/** Spec helper. `createTestRequestContext` with the hub rules of `requireOperator` under a bound staff policy and of
 * `requirePermission`: both refuse with the `ForbiddenException` of the hub. @experimental */
export function createManagedTestRequestContext(overrides: Partial<PluginRequestContext> = {}): PluginRequestContext {
  const ctx = createTestRequestContext({
    requireOperator: (policy) => {
      if (ctx.isOperatorAudience) return;
      const adminOrganizationId = policy?.adminOrganizationId ?? '';
      if (ctx.authType === 'api-key' && adminOrganizationId !== '' && ctx.organizationId === adminOrganizationId)
        return;
      throw new ForbiddenException('This action is restricted to the instance operator');
    },
    requirePermission: (resource, action) => {
      if (ctx.permissions.has(`${resource}:${action}`)) return;
      throw new ForbiddenException('You do not have permission to perform this action');
    },
    ...overrides,
  });
  return ctx;
}
