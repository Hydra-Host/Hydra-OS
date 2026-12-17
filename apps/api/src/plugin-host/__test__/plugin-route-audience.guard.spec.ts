// proves the audience rule of a plugin route: the table decides, tenant and public pass, operator and staff ask the
// request context, and a request with no identity is refused instead of failing.
import type { RouteAudience } from '@hydrahost/plugin-sdk';
import { ForbiddenException } from '@nestjs/common';
import { ExecutionContextHost } from '@nestjs/core/helpers/execution-context-host';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { describe, expect, it } from 'vitest';

import { PluginRouteAudienceGuard } from '../plugin-route-audience.guard';
import { NO_PLUGIN_ROUTES, type PluginRouteLookup } from '../plugin-route-table';

class FixtureController {
  handler() {}
}

const executionContext = new ExecutionContextHost([{}, {}], FixtureController, FixtureController.prototype.handler);

function tableOf(audience: RouteAudience): PluginRouteLookup {
  return { audienceOf: (handler) => (handler === FixtureController.prototype.handler ? audience : undefined) };
}

function tableOfManifestValue(value: string): PluginRouteLookup {
  const audience: RouteAudience = JSON.parse(JSON.stringify(value));
  return tableOf(audience);
}

function caller(facts: { resolvesOperatorScope: boolean; isStaff: boolean }) {
  return { identity: {}, ...facts };
}

const NOBODY = caller({ resolvesOperatorScope: false, isStaff: false });

describe('PluginRouteAudienceGuard', () => {
  it('passes a handler that the table does not know', () => {
    const guard = new PluginRouteAudienceGuard(NO_PLUGIN_ROUTES, NOBODY);

    expect(guard.canActivate(executionContext)).toBe(true);
  });

  it.each<RouteAudience>(['tenant', 'public'])('passes %s for each caller', (audience) => {
    const guard = new PluginRouteAudienceGuard(tableOf(audience), NOBODY);

    expect(guard.canActivate(executionContext)).toBe(true);
  });

  it('operator: passes a caller that resolves the operator scope and refuses each other caller', () => {
    const passing = new PluginRouteAudienceGuard(
      tableOf('operator'),
      caller({ resolvesOperatorScope: true, isStaff: false }),
    );
    const refusing = new PluginRouteAudienceGuard(
      tableOf('operator'),
      caller({ resolvesOperatorScope: false, isStaff: true }),
    );

    expect(passing.canActivate(executionContext)).toBe(true);
    expect(() => refusing.canActivate(executionContext)).toThrow(new ForbiddenException('Operator access required'));
  });

  it('operator: refuses a request with no identity even when the caller reports the operator scope', () => {
    const guard = new PluginRouteAudienceGuard(tableOf('operator'), {
      identity: undefined,
      resolvesOperatorScope: true,
      isStaff: true,
    });

    expect(() => guard.canActivate(executionContext)).toThrow(new ForbiddenException('Operator access required'));
  });

  it('staff: refuses a caller that resolves the operator scope but is not staff', () => {
    const guard = new PluginRouteAudienceGuard(
      tableOf('staff'),
      caller({ resolvesOperatorScope: true, isStaff: false }),
    );

    expect(() => guard.canActivate(executionContext)).toThrow(new ForbiddenException('Staff access required'));
  });

  it('staff: passes staff', () => {
    const guard = new PluginRouteAudienceGuard(tableOf('staff'), caller({ resolvesOperatorScope: true, isStaff: true }));

    expect(guard.canActivate(executionContext)).toBe(true);
  });

  it.each(['admin', 'constructor'])('refuses a route whose audience the guard does not know: %s', (value) => {
    const guard = new PluginRouteAudienceGuard(
      tableOfManifestValue(value),
      caller({ resolvesOperatorScope: true, isStaff: true }),
    );

    expect(() => guard.canActivate(executionContext)).toThrow(new ForbiddenException('Unknown route audience'));
  });

  it.each<[RouteAudience, string]>([
    ['operator', 'Operator access required'],
    ['staff', 'Staff access required'],
  ])('%s: refuses a request with no identity', (audience, refusal) => {
    const guard = new PluginRouteAudienceGuard(tableOf(audience), new ContextService(new DesignationOperatorPolicy()));

    expect(() => guard.canActivate(executionContext)).toThrow(new ForbiddenException(refusal));
  });

  it.each<RouteAudience>(['tenant', 'public'])('%s: passes a request with no identity', (audience) => {
    const guard = new PluginRouteAudienceGuard(tableOf(audience), new ContextService(new DesignationOperatorPolicy()));

    expect(guard.canActivate(executionContext)).toBe(true);
  });
});
