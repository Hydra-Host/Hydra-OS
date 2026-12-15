import { CanActivate, Inject, Injectable, Optional } from '@nestjs/common';

import { PLUGIN_REQUEST_CONTEXT, type PluginRequestContext } from './request-context';

/** Optional plugin-config org id accepted in addition to instance operators. Empty/absent is fail-closed for that grant.
 * @deprecated ignored for a session when a staff policy is bound; the operator audience applies */
export const PLUGIN_OPERATOR_ADMIN_ORG = Symbol.for('@hydrahost/plugin-sdk/PLUGIN_OPERATOR_ADMIN_ORG');

/** Module provider required: an unresolvable controller-scoped guard is silently skipped (bypass). */
@Injectable()
export class PluginOperatorGuard implements CanActivate {
  constructor(
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly ctx: PluginRequestContext,
    @Optional() @Inject(PLUGIN_OPERATOR_ADMIN_ORG) private readonly adminOrganizationId?: string,
  ) {}

  canActivate(): boolean {
    this.ctx.requireOperator({ adminOrganizationId: this.adminOrganizationId ?? '' });
    return true;
  }
}

/** Checks who the caller acts for, then the permission of its role. An API key of the admin organization passes the first
 * check with any role, so the permission is what limits it. An empty or absent `adminOrganizationId` gives no key that grant. */
export function requireOperatorPermission(
  ctx: Pick<PluginRequestContext, 'requireOperator' | 'requirePermission'>,
  resource: string,
  action: string,
  adminOrganizationId?: string,
): void {
  ctx.requireOperator({ adminOrganizationId: adminOrganizationId ?? '' });
  ctx.requirePermission(resource, action);
}
