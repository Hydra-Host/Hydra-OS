import type { RouteAudience } from '@hydrahost/plugin-sdk';
import { CanActivate, ExecutionContext, ForbiddenException, Inject, Injectable } from '@nestjs/common';
import { ContextService } from 'src/common/context/context.service';

import { PLUGIN_ROUTE_TABLE, type PluginRouteLookup } from './plugin-route-table';

type AudienceCaller = Pick<ContextService, 'resolvesOperatorScope' | 'isStaff'>;

interface AudienceRule {
  passes(caller: AudienceCaller): boolean;
  refusal: string;
}

// null: the identity guard alone decides the audience
const AUDIENCE_RULES: Record<RouteAudience, AudienceRule | null> = {
  public: null,
  tenant: null,
  operator: { passes: (caller) => caller.resolvesOperatorScope, refusal: 'Operator access required' },
  staff: { passes: (caller) => caller.isStaff, refusal: 'Staff access required' },
};

@Injectable()
export class PluginRouteAudienceGuard implements CanActivate {
  constructor(
    // required, with no empty default: a guard with no table would pass each route
    @Inject(PLUGIN_ROUTE_TABLE) private readonly pluginRoutes: PluginRouteLookup,
    @Inject(ContextService) private readonly caller: AudienceCaller & { readonly identity: object | undefined },
  ) {}

  canActivate(context: ExecutionContext): boolean {
    const audience = this.pluginRoutes.audienceOf(context.getHandler());
    if (audience === undefined) return true;
    // the table holds manifest values, which the types do not bind
    if (!Object.hasOwn(AUDIENCE_RULES, audience)) throw new ForbiddenException('Unknown route audience');
    const rule = AUDIENCE_RULES[audience];
    if (rule === null) return true;
    // a session-only handler has no identity, and the audience getters throw without one
    if (this.caller.identity !== undefined && rule.passes(this.caller)) return true;
    throw new ForbiddenException(rule.refusal);
  }
}
