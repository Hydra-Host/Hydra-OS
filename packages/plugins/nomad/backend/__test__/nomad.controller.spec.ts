import type { PluginRequestContext } from '@hydrahost/plugin-sdk';
import { createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
import { ForbiddenException } from '@nestjs/common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { contractFragment } from '../../contract';
import { NomadController } from '../nomad.controller';

function makeCtx(): PluginRequestContext {
  return createTestRequestContext({
    firstName: 'A',
    lastName: 'B',
    organizationId: '99999999-9999-4999-8999-999999999999',
    role: 'Member',
    isInstanceOperator: true,
    requirePermission: vi.fn(),
  });
}

async function invoke(handler: unknown, args: unknown) {
  const route = handler as (a: unknown) => Promise<unknown>;
  return route(args);
}

const ROUTES = [
  { route: 'validate', service: 'validate', permission: 'inspect', args: { body: { spec: 'job' } } },
  { route: 'plan', service: 'plan', permission: 'inspect', args: { body: { spec: 'job' } } },
  { route: 'submit', service: 'submit', permission: 'manage', args: { body: { spec: 'job' } } },
  { route: 'status', service: 'status', permission: 'inspect', args: { query: { jobId: 'boss' } } },
  { route: 'dispatch', service: 'dispatch', permission: 'run', args: { body: { jobId: 'boss' } } },
  { route: 'logs', service: 'logs', permission: 'inspect', args: { query: { allocId: 'a' } } },
  { route: 'allocs', service: 'allocs', permission: 'inspect', args: { query: { jobId: 'boss' } } },
  { route: 'job', service: 'readJob', permission: 'inspect', args: { query: { jobId: 'boss' } } },
  { route: 'nodes', service: 'nodes', permission: 'inspect', args: { query: {} } },
  { route: 'varUpsert', service: 'varUpsert', permission: 'manage', args: { body: { path: 'p', items: {} } } },
  { route: 'varExists', service: 'varExists', permission: 'inspect', args: { body: { paths: ['p'] } } },
  { route: 'varMerge', service: 'varMerge', permission: 'manage', args: { body: { path: 'p', items: {} } } },
  { route: 'varCopy', service: 'varCopy', permission: 'manage', args: { body: { from: 'a', to: 'b' } } },
  { route: 'varDelete', service: 'varDelete', permission: 'manage', args: { body: { path: 'p' } } },
  { route: 'start', service: 'start', permission: 'manage', args: { body: { jobId: 'boss' } } },
  { route: 'stop', service: 'stop', permission: 'manage', args: { body: { jobId: 'boss' } } },
] as const;

describe('NomadController permissions', () => {
  let ctx: PluginRequestContext;
  let jobs: Record<string, ReturnType<typeof vi.fn>>;
  let controller: NomadController;

  beforeEach(() => {
    ctx = makeCtx();
    jobs = Object.fromEntries(ROUTES.map((r) => [r.service, vi.fn().mockResolvedValue({ ok: true })]));
    controller = new NomadController(jobs as never, ctx);
  });

  it.each(ROUTES)('$route requires nomad:$permission and then calls the service', async (r) => {
    const handler = (controller as unknown as Record<string, () => unknown>)[r.route]!();
    const result = await invoke(handler, r.args);

    expect(ctx.requirePermission).toHaveBeenCalledWith('nomad', r.permission);
    expect(jobs[r.service]).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ status: 200, body: { ok: true } });
  });

  it.each(ROUTES)('$route does not reach the service when the permission is refused', async (r) => {
    vi.mocked(ctx.requirePermission).mockImplementation(() => {
      throw new ForbiddenException();
    });
    const handler = (controller as unknown as Record<string, () => unknown>)[r.route]!();

    await expect(invoke(handler, r.args)).rejects.toThrow(ForbiddenException);
    expect(jobs[r.service]).not.toHaveBeenCalled();
  });

  it('checks every route of the contract and every handler of the controller', () => {
    const contractKey = (route: string) => `nomad${route[0]!.toUpperCase()}${route.slice(1)}`;
    const checked = [...ROUTES.map((r) => r.route), 'health'];
    const handlers = Object.getOwnPropertyNames(NomadController.prototype).filter((name) => name !== 'constructor');

    expect(new Set(checked.map(contractKey))).toEqual(new Set(Object.keys(contractFragment)));
    expect(new Set(handlers)).toEqual(new Set(checked));
  });

  it('health answers without a permission beyond the operator guard', async () => {
    const result = await invoke(controller.health(), {});

    expect(ctx.requirePermission).not.toHaveBeenCalled();
    expect(result).toEqual({ status: 200, body: { ok: true, pluginId: 'nomad' } });
  });
});
