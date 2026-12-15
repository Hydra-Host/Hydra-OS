import { type contract } from '@repo/api-client';
import { type ClientInferResponseBody } from '@ts-rest/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

const plugins = vi.hoisted(() => {
  const entry = (pluginId: string, path: string) => ({ kind: 'route', pluginId, path, options: {} });
  const publicRoute = (path: string) => ({ path, layout: 'navbar', component: () => null });
  return {
    tabled: vi.fn(async () => ({
      rootRoute: { component: () => null, label: 'Tabled' },
      routes: [entry('tabled', '/users/$userId'), entry('tabled', '/users/$userId/keys')],
    })),
    orphan: vi.fn(async () => ({ routes: [entry('orphan', '/')] })),
    publicTabled: vi.fn(async () => ({
      rootRoute: { component: () => null, label: 'Public tabled' },
      publicRoutes: [publicRoute('/ext/public-tabled')],
      routes: [entry('publicTabled', '/operator')],
    })),
    publicOrphan: vi.fn(async () => ({
      publicRoutes: [publicRoute('/ext/public-orphan')],
      routes: [entry('publicOrphan', '/operator')],
    })),
  };
});

const enabledPlugins = vi.hoisted(
  () =>
    ({
      pluginIds: ['tabled', 'orphan', 'publicTabled', 'publicOrphan'],
      frontendKinds: { tabled: 'bundled', orphan: 'bundled', publicTabled: 'bundled', publicOrphan: 'bundled' },
    }) satisfies ClientInferResponseBody<typeof contract.getEnabledPlugins, 200>,
);

vi.mock('@repo/api-client', () => ({
  createApiClient: () => ({
    getEnabledPlugins: async () => ({ status: 200, body: enabledPlugins }),
    getPluginHostContext: async () => ({ status: 200, body: { isInstanceOperator: false } }),
  }),
}));

vi.mock('@hydrahost/plugins-config/frontend', () => ({
  default: [
    { plugin: { id: 'tabled', version: '0.0.0', frontend: plugins.tabled } },
    { plugin: { id: 'orphan', version: '0.0.0', frontend: plugins.orphan } },
    { plugin: { id: 'publicTabled', version: '0.0.0', frontend: plugins.publicTabled } },
    { plugin: { id: 'publicOrphan', version: '0.0.0', frontend: plugins.publicOrphan } },
  ],
}));

const { loadPluginRegistry } = await import('../registry');
const noCorePath = () => false;

afterEach(() => {
  vi.restoreAllMocks();
});

describe('loadPluginRegistry declared route tables', () => {
  it('keeps the declared table beside the root route', async () => {
    const registry = await loadPluginRegistry(noCorePath);

    expect(registry.routes.get('tabled')?.table.map((route) => route.path)).toEqual([
      '/users/$userId',
      '/users/$userId/keys',
    ]);
    expect(registry.routes.get('tabled')?.audience).toBe('tenant');
  });

  it('ignores a table that has no root route, and logs it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const registry = await loadPluginRegistry(noCorePath);

    expect(registry.routes.has('orphan')).toBe(false);
    expect(error).toHaveBeenCalledWith(
      '[plugin-host] plugin "orphan" declares routes without a rootRoute; routes ignored',
    );
  });

  it('keeps the table and the public routes of a module that declares both with a root route', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const registry = await loadPluginRegistry(noCorePath);

    expect(registry.routes.get('publicTabled')?.table.map((route) => route.path)).toEqual(['/operator']);
    expect(registry.publicRoutes.filter((route) => route.pluginId === 'publicTabled')).toHaveLength(1);
    expect(error.mock.calls.flat().filter((line) => String(line).includes('"publicTabled"'))).toEqual([]);
  });

  it('keeps the public routes and ignores a table beside them that has no root route, and logs it', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const registry = await loadPluginRegistry(noCorePath);

    expect(registry.routes.has('publicOrphan')).toBe(false);
    expect(registry.publicRoutes.map((route) => route.route.path)).toContain('/ext/public-orphan');
    expect(error).toHaveBeenCalledWith(
      '[plugin-host] plugin "publicOrphan" declares routes without a rootRoute; routes ignored',
    );
  });
});
