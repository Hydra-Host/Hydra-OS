// mountPluginRouteTables, pluginRouteAccess and pluginAudienceAccess on the hub-shaped memory router of the fixture,
// with the registry provider as the caller. The session and the registry loader are doubles.
import type { PluginRouteTable } from '@hydrahost/plugin-sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider, type AnyRouter } from '@tanstack/react-router';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useIsInstanceOperator } from '~/hooks/use-is-instance-operator';
import { usePermissions } from '~/hooks/use-permissions';
import { tsr } from '~/lib/api';

import {
  mountPluginRouteTables,
  pluginAudienceAccess,
  pluginRouteAccess,
  type PluginRouteMountOptions,
} from '../mount-plugin-routes';
import type { PluginAudience } from '../plugin-audience';
import { PluginRegistryProvider } from '../plugin-registry-provider';
import type { PluginRegistry } from '../registry';

import {
  createHost,
  createHostRouter,
  createQueryClient,
  HISTORY_PERMISSION,
  loadHistory,
  MOUNT,
  PLUGIN_ID,
  renderRouter,
  resetFixture,
  routes,
  type Host,
} from './fixtures/route-table-plugin';

const doubles = vi.hoisted(() => ({
  session: { data: { user: { id: 'user-1' }, session: { activeOrganizationId: 'org-1' } } },
  loadRegistry: vi.fn(),
}));

vi.mock('@repo/auth/client', () => ({ useSession: () => doubles.session }));
vi.mock('../registry', () => ({
  EMPTY_PLUGIN_REGISTRY: { slots: new Map(), routes: new Map(), publicRoutes: [] },
  loadPluginRegistry: doubles.loadRegistry,
}));
vi.mock('~/components/boot-screen', () => ({ BootScreen: () => 'booting' }));

const SPLAT_ROUTE_ID = '/_app/plugins/$pluginId/$';
const UNSUPPORTED_ROUTER =
  '[plugin-host] this router build has no setRoutes or buildRouteTree; plugin route tables are not mounted';

const STAFF_CONTEXT = { isInstanceOperator: false, isOperatorAudience: true, isStaff: true };
const OPERATOR_CONTEXT = { isInstanceOperator: true, isOperatorAudience: true, isStaff: false };
const TENANT_CONTEXT = { isInstanceOperator: false, isOperatorAudience: false, isStaff: false };

const at = (path: string) => `${MOUNT}${path}`;
const REFUSED = () => Response.json({ statusCode: 401, message: 'Unauthorized' }, { status: 401 });
const isHostContextRequest = (input: RequestInfo | URL) => String(input).includes('/plugins/host-context');
const isCorePath = () => false;

function registryOf(tables: Record<string, PluginRouteTable>, audience: PluginAudience = 'tenant'): PluginRegistry {
  return {
    slots: new Map(),
    publicRoutes: [],
    routes: new Map(
      Object.entries(tables).map(([pluginId, table]) => [
        pluginId,
        { pluginId, route: { component: () => null, label: pluginId }, table, audience },
      ]),
    ),
  };
}

const acmeRegistry = () => registryOf({ [PLUGIN_ID]: routes });

function tableOf(pluginId: string, paths: readonly string[]): PluginRouteTable {
  return paths.map((path) => ({ kind: 'route', pluginId, path, options: { component: () => `${pluginId}${path}` } }));
}

function mountOptions(router: AnyRouter): PluginRouteMountOptions {
  return { router, parentRouteId: '/_app', canAccess: () => true, canEnter: () => true };
}

function leafRouteId(router: AnyRouter, href: string): string | undefined {
  return router.getMatchedRoutes(href)[0].at(-1)?.id;
}

type OnRegistry = (registry: PluginRegistry) => void;

function renderWithProvider(host: Host, href: string, callbackOf = (mount: OnRegistry): OnRegistry => mount) {
  const queryClient = createQueryClient();
  const router = createHostRouter(host, href, queryClient);
  const options = mountOptions(router);
  const mount = vi.fn((registry: PluginRegistry) => mountPluginRouteTables(options, registry));
  const tree = (client: QueryClient) => (
    <QueryClientProvider client={client}>
      <PluginRegistryProvider isCorePath={isCorePath} onRegistry={callbackOf(mount)}>
        <RouterProvider router={router} />
      </PluginRegistryProvider>
    </QueryClientProvider>
  );
  const view = render(tree(queryClient));
  return { router, mount, rerender: () => view.rerender(tree(queryClient)) };
}

beforeEach(() => {
  resetFixture();
  doubles.session = { data: { user: { id: 'user-1' }, session: { activeOrganizationId: 'org-1' } } };
  doubles.loadRegistry.mockReset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('mountPluginRouteTables', () => {
  it('mounts before the first match, so a deep link to a lazy child renders that page and never the splat page', async () => {
    const Splat = vi.fn(() => <p>splat page</p>);
    doubles.loadRegistry.mockResolvedValue(acmeRegistry());

    renderWithProvider(createHost(Splat), at('/items/1/history'));

    expect(await screen.findByText('History of item 1: created, renamed')).toBeInTheDocument();
    expect(Splat).not.toHaveBeenCalled();
  });

  it('matches a location again after a mount', async () => {
    const queryClient = createQueryClient();
    const router = createHostRouter(createHost(), at('/items'), queryClient);
    renderRouter(router, queryClient);
    expect(await screen.findByText('splat page')).toBeInTheDocument();

    act(() => mountPluginRouteTables(mountOptions(router), acmeRegistry()));

    expect(await screen.findByRole('heading', { name: 'Items' })).toBeInTheDocument();
    expect(screen.queryByText('splat page')).not.toBeInTheDocument();
  });

  it('removes each plugin mount on an identity change', async () => {
    let resolveSecondLoad = (_registry: PluginRegistry) => {};
    const secondLoad = new Promise<PluginRegistry>((resolve) => {
      resolveSecondLoad = resolve;
    });
    doubles.loadRegistry.mockResolvedValueOnce(acmeRegistry()).mockReturnValue(secondLoad);
    const { router, rerender } = renderWithProvider(createHost(), at('/items/1'));
    await screen.findByText('Overview of Anvil');
    expect(leafRouteId(router, at('/items'))).toBe(`/_app${MOUNT}/items/`);

    doubles.session = { data: { user: { id: 'user-2' }, session: { activeOrganizationId: 'org-1' } } };
    rerender();

    expect(leafRouteId(router, at('/items'))).toBe(SPLAT_ROUTE_ID);
    expect(doubles.loadRegistry).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('splat page')).toBeInTheDocument();
    expect(screen.queryByText('Overview of Anvil')).not.toBeInTheDocument();

    await act(async () => {
      resolveSecondLoad(acmeRegistry());
      await secondLoad;
    });

    expect(await screen.findByText('Overview of Anvil')).toBeInTheDocument();
    expect(screen.queryByText('splat page')).not.toBeInTheDocument();
  });

  it('keeps the registry and its mounts when the caller passes a new callback on a render', async () => {
    doubles.loadRegistry.mockResolvedValue(acmeRegistry());
    const { router, mount, rerender } = renderWithProvider(
      createHost(),
      at('/items/1'),
      (mounted) => (registry) => mounted(registry),
    );
    await screen.findByText('Overview of Anvil');
    expect(mount).toHaveBeenCalledTimes(2);

    rerender();

    expect(doubles.loadRegistry).toHaveBeenCalledTimes(1);
    expect(mount).toHaveBeenCalledTimes(2);
    expect(leafRouteId(router, at('/items'))).toBe(`/_app${MOUNT}/items/`);
    expect(screen.getByText('Overview of Anvil')).toBeInTheDocument();
  });

  it('logs once and mounts nothing on a router with no setRoutes', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const router = createHostRouter(createHost(), at('/items'), createQueryClient());
    Reflect.set(router, 'setRoutes', undefined);

    mountPluginRouteTables(mountOptions(router), acmeRegistry());

    expect(error.mock.calls).toEqual([[UNSUPPORTED_ROUTER]]);
    expect(leafRouteId(router, at('/items'))).toBe(SPLAT_ROUTE_ID);
  });

  it('mounts the good plugin and logs the bad one', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const router = createHostRouter(createHost(), '/', createQueryClient());

    mountPluginRouteTables(
      mountOptions(router),
      registryOf({ [PLUGIN_ID]: routes, twice: tableOf('twice', ['/a', '/a']) }),
    );

    expect(leafRouteId(router, at('/items'))).toBe(`/_app${MOUNT}/items/`);
    expect(leafRouteId(router, '/plugins/twice/a')).toBe(SPLAT_ROUTE_ID);
    expect(error.mock.calls).toEqual([
      ['[plugin-host] plugin "twice" declares the route path "/a" twice; routes of plugin "twice" not mounted'],
    ]);
  });

  it('keeps the core children of the parent route', () => {
    const host = createHost();
    const router = createHostRouter(host, '/', createQueryClient());
    const childIds = (): unknown => router.routesById['/_app'].children.map((child: { id: string }) => child.id);

    mountPluginRouteTables(mountOptions(router), acmeRegistry());
    expect(childIds()).toEqual([SPLAT_ROUTE_ID, `/_app${MOUNT}`]);

    mountPluginRouteTables(mountOptions(router), registryOf({ beta: tableOf('beta', ['/']) }));
    expect(childIds()).toEqual([SPLAT_ROUTE_ID, '/_app/plugins/beta']);

    mountPluginRouteTables(mountOptions(router), registryOf({}));
    expect(childIds()).toEqual([SPLAT_ROUTE_ID]);
  });

  it('sends the mount root of a plugin with a public route to that path, and mounts its table below', async () => {
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    const queryClient = createQueryClient();
    const router = createHostRouter(createHost(), `${MOUNT}?offerId=1`, queryClient);
    const registry: PluginRegistry = {
      ...acmeRegistry(),
      publicRoutes: [
        { pluginId: 'other', route: { path: '/ext/other', layout: 'navbar', component: () => null } },
        { pluginId: PLUGIN_ID, route: { path: '/ext/acme/listings', layout: 'navbar', component: () => null } },
      ],
    };

    mountPluginRouteTables(mountOptions(router), registry);
    renderRouter(router, queryClient);

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/ext/acme/listings?offerId=1'));
    expect(leafRouteId(router, MOUNT)).toBe(`/_app${MOUNT}/`);
    expect(leafRouteId(router, at('/items'))).toBe(`/_app${MOUNT}/items/`);
  });

  it('does not mount a table that declares the root path beside a public route, and logs it', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const router = createHostRouter(createHost(), '/', createQueryClient());
    const registry: PluginRegistry = {
      ...registryOf({ beta: tableOf('beta', ['/', '/a']) }),
      publicRoutes: [{ pluginId: 'beta', route: { path: '/ext/beta', layout: 'navbar', component: () => null } }],
    };

    mountPluginRouteTables(mountOptions(router), registry);

    expect(leafRouteId(router, '/plugins/beta/a')).toBe(SPLAT_ROUTE_ID);
    expect(error.mock.calls).toEqual([
      [
        '[plugin-host] plugin "beta" declares the route path "/" beside a public route; routes of plugin "beta" not mounted',
      ],
    ]);
  });

  it('asks canEnter with the audience of the registry entry', async () => {
    const queryClient = createQueryClient();
    const router = createHostRouter(createHost(), at('/items/1'), queryClient);
    const canEnter = vi.fn((_audience: PluginAudience) => true);

    mountPluginRouteTables({ ...mountOptions(router), canEnter }, registryOf({ [PLUGIN_ID]: routes }, 'staff'));
    renderRouter(router, queryClient);

    expect(await screen.findByText('Overview of Anvil')).toBeInTheDocument();
    expect(canEnter).toHaveBeenCalledWith('staff');
  });
});

describe('pluginRouteAccess', () => {
  it('waits for the permissions of the viewer', async () => {
    let respond = (_response: Response) => {};
    const fetchOrganizations = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      isHostContextRequest(input) ? REFUSED() : fetchOrganizations(),
    );
    const queryClient = createQueryClient();
    const canAccess = pluginRouteAccess(queryClient, () => 'org-1');
    const settled = vi.fn();

    const held = canAccess(HISTORY_PERMISSION);
    const missing = canAccess({ resource: 'acme-item', action: 'delete' });
    void held.then(settled);
    await vi.waitFor(() => expect(fetchOrganizations).toHaveBeenCalledTimes(1));
    expect(settled).not.toHaveBeenCalled();

    respond(
      Response.json({
        data: [
          { id: 'org-1', permissions: ['acme-item:audit'] },
          { id: 'org-2', permissions: ['acme-item:delete'] },
        ],
      }),
    );

    await expect(held).resolves.toBe(true);
    await expect(missing).resolves.toBe(false);
    await expect(pluginRouteAccess(queryClient, () => 'org-2')(HISTORY_PERMISSION)).resolves.toBe(false);
    await expect(pluginRouteAccess(queryClient, () => undefined)(HISTORY_PERMISSION)).resolves.toBe(false);
    expect(fetchOrganizations).toHaveBeenCalledTimes(1);
  });

  it('denies when the organizations answer is not a 200', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ statusCode: 401, message: 'Unauthorized' }, { status: 401 })),
    );

    const canAccess = pluginRouteAccess(createQueryClient(), () => 'org-1');

    await expect(canAccess(HISTORY_PERMISSION)).resolves.toBe(false);
  });

  it('rejects when the organizations fetch fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    const canAccess = pluginRouteAccess(createQueryClient(), () => 'org-1');

    await expect(canAccess(HISTORY_PERMISSION)).rejects.toThrow('Failed to fetch');
  });

  it('reads the permissions of the organization that the hub acts as, not of the active one', async () => {
    const fetchHostContext = vi.fn(() => Response.json({ ...STAFF_CONTEXT, organizationId: 'org-2' }));
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      isHostContextRequest(input)
        ? fetchHostContext()
        : Response.json({
            data: [
              { id: 'org-1', permissions: ['acme-item:audit'] },
              { id: 'org-2', permissions: ['acme-item:delete'] },
            ],
          }),
    );
    const queryClient = createQueryClient();
    const canAccess = pluginRouteAccess(queryClient, () => 'org-1');

    await expect(canAccess({ resource: 'acme-item', action: 'delete' })).resolves.toBe(true);
    await expect(canAccess(HISTORY_PERMISSION)).resolves.toBe(false);
    await expect(
      pluginRouteAccess(queryClient, () => undefined)({ resource: 'acme-item', action: 'delete' }),
    ).resolves.toBe(true);
    expect(fetchHostContext).toHaveBeenCalledTimes(1);
  });

  it('reads the permissions of the active organization when the hub names none', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      isHostContextRequest(input)
        ? Response.json(TENANT_CONTEXT)
        : Response.json({ data: [{ id: 'org-1', permissions: ['acme-item:audit'] }] }),
    );

    const canAccess = pluginRouteAccess(createQueryClient(), () => 'org-1');

    await expect(canAccess(HISTORY_PERMISSION)).resolves.toBe(true);
  });

  it('lets a rendered usePermissions finish loading when the host context request is refused', async () => {
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      isHostContextRequest(input)
        ? REFUSED()
        : Response.json({ data: [{ id: 'org-1', permissions: ['acme-item:audit'] }] }),
    );
    function Probe() {
      const { can, isLoading } = usePermissions();
      return <p>{isLoading ? 'loading' : `audit:${can('acme-item', 'audit')}`}</p>;
    }

    render(
      <QueryClientProvider client={createQueryClient()}>
        <tsr.ReactQueryProvider>
          <Probe />
        </tsr.ReactQueryProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText('audit:true')).toBeInTheDocument();
  });

  it('shares one fetch and one answer with a rendered usePermissions', async () => {
    const fetchOrganizations = vi.fn(async (_input: RequestInfo | URL) =>
      Response.json({ data: [{ id: 'org-1', permissions: ['acme-item:audit'] }] }),
    );
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      isHostContextRequest(input) ? REFUSED() : fetchOrganizations(input),
    );
    const queryClient = createQueryClient();
    function Probe() {
      const { can, isLoading } = usePermissions();
      return <p>{isLoading ? 'loading' : `audit:${can('acme-item', 'audit')} delete:${can('acme-item', 'delete')}`}</p>;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <tsr.ReactQueryProvider>
          <Probe />
        </tsr.ReactQueryProvider>
      </QueryClientProvider>,
    );
    const canAccess = pluginRouteAccess(queryClient, () => 'org-1');

    await expect(canAccess(HISTORY_PERMISSION)).resolves.toBe(true);
    await expect(canAccess({ resource: 'acme-item', action: 'delete' })).resolves.toBe(false);
    expect(await screen.findByText('audit:true delete:false')).toBeInTheDocument();
    expect(fetchOrganizations).toHaveBeenCalledTimes(1);
    expect(String(fetchOrganizations.mock.calls[0]?.[0])).toContain('pageSize=100');
  });

  it('shares one host context answer that names an organization with a rendered usePermissions', async () => {
    const fetchHostContext = vi.fn(() => Response.json({ ...STAFF_CONTEXT, organizationId: 'org-2' }));
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      isHostContextRequest(input)
        ? fetchHostContext()
        : Response.json({
            data: [
              { id: 'org-1', permissions: ['acme-item:audit'] },
              { id: 'org-2', permissions: ['acme-item:delete'] },
            ],
          }),
    );
    const queryClient = createQueryClient();
    function Probe() {
      const { can, isLoading } = usePermissions();
      return <p>{isLoading ? 'loading' : `audit:${can('acme-item', 'audit')} delete:${can('acme-item', 'delete')}`}</p>;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <tsr.ReactQueryProvider>
          <Probe />
        </tsr.ReactQueryProvider>
      </QueryClientProvider>,
    );

    await expect(
      pluginRouteAccess(queryClient, () => 'org-1')({ resource: 'acme-item', action: 'delete' }),
    ).resolves.toBe(true);
    expect(await screen.findByText('audit:false delete:true')).toBeInTheDocument();
    expect(fetchHostContext).toHaveBeenCalledTimes(1);
  });

  it('asks the host context once and answers a refused request with no retry delay on a query client that retries by default', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const fetchHostContext = vi.fn(() => REFUSED());
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) =>
      isHostContextRequest(input)
        ? fetchHostContext()
        : Response.json({ data: [{ id: 'org-1', permissions: ['acme-item:audit'] }] }),
    );
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: 1 } } });
    const answer = vi.fn();
    const askedAt = Date.now();

    void pluginRouteAccess(queryClient, () => 'org-1')(HISTORY_PERMISSION).then(answer);
    await vi.waitFor(() => expect(answer).toHaveBeenCalledWith(true));

    expect(fetchHostContext).toHaveBeenCalledTimes(1);
    expect(Date.now() - askedAt).toBeLessThan(1000);
  });
});

describe('pluginAudienceAccess', () => {
  it('answers the tenant audience with no request', async () => {
    const fetchHostContext = vi.fn();
    vi.stubGlobal('fetch', fetchHostContext);

    await expect(pluginAudienceAccess(createQueryClient())('tenant')).resolves.toBe(true);
    expect(fetchHostContext).not.toHaveBeenCalled();
  });

  it('reads the facts again after the stale time', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let context = STAFF_CONTEXT;
    const fetchHostContext = vi.fn(async () => Response.json(context));
    vi.stubGlobal('fetch', fetchHostContext);
    const canEnter = pluginAudienceAccess(createQueryClient());

    await expect(canEnter('staff')).resolves.toBe(true);
    await expect(canEnter('operator')).resolves.toBe(true);
    expect(fetchHostContext).toHaveBeenCalledTimes(1);

    context = TENANT_CONTEXT;
    vi.setSystemTime(Date.now() + 61_000);

    await expect(canEnter('staff')).resolves.toBe(false);
    expect(fetchHostContext).toHaveBeenCalledTimes(2);
  });

  it('denies when the host context answer is not a 200', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ statusCode: 401, message: 'Unauthorized' }, { status: 401 })),
    );

    await expect(pluginAudienceAccess(createQueryClient())('operator')).resolves.toBe(false);
  });

  it('rejects when the host context fetch fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );

    await expect(pluginAudienceAccess(createQueryClient())('staff')).rejects.toThrow('Failed to fetch');
  });

  it('asks once and answers a refused request with no retry delay on a query client that retries by default', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const fetchHostContext = vi.fn(async () =>
      Response.json({ statusCode: 401, message: 'Unauthorized' }, { status: 401 }),
    );
    vi.stubGlobal('fetch', fetchHostContext);
    const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: 1 } } });
    const answer = vi.fn();
    const askedAt = Date.now();

    void pluginAudienceAccess(queryClient)('operator').then(answer);
    await vi.waitFor(() => expect(answer).toHaveBeenCalledWith(false));

    expect(fetchHostContext).toHaveBeenCalledTimes(1);
    expect(Date.now() - askedAt).toBeLessThan(1000);
  });

  it('denies staff while the hub reports no staff', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(OPERATOR_CONTEXT)),
    );
    const canEnter = pluginAudienceAccess(createQueryClient());

    await expect(canEnter('staff')).resolves.toBe(false);
    await expect(canEnter('operator')).resolves.toBe(true);
  });

  it('shares one request with a rendered useIsInstanceOperator', async () => {
    const fetchHostContext = vi.fn(async () => Response.json(OPERATOR_CONTEXT));
    vi.stubGlobal('fetch', fetchHostContext);
    const queryClient = createQueryClient();
    function Probe() {
      const { isInstanceOperator, isPending } = useIsInstanceOperator();
      return <p>{isPending ? 'loading' : `operator:${isInstanceOperator}`}</p>;
    }

    render(
      <QueryClientProvider client={queryClient}>
        <tsr.ReactQueryProvider>
          <Probe />
        </tsr.ReactQueryProvider>
      </QueryClientProvider>,
    );

    await expect(pluginAudienceAccess(queryClient)('operator')).resolves.toBe(true);
    expect(await screen.findByText('operator:true')).toBeInTheDocument();
    expect(fetchHostContext).toHaveBeenCalledTimes(1);
  });

  it.each([
    { before: TENANT_CONTEXT, after: OPERATOR_CONTEXT, allowed: true },
    { before: OPERATOR_CONTEXT, after: TENANT_CONTEXT, allowed: false },
  ])(
    'answers $allowed from the facts of the new identity, and nothing from the old ones, after the registry provider sees an identity change',
    async ({ before, after, allowed }) => {
      let resolveSecondAnswer = (_response: Response) => {};
      const secondAnswer = new Promise<Response>((resolve) => {
        resolveSecondAnswer = resolve;
      });
      const fetchHostContext = vi.fn().mockResolvedValueOnce(Response.json(before)).mockReturnValue(secondAnswer);
      vi.stubGlobal('fetch', fetchHostContext);
      doubles.loadRegistry.mockResolvedValue(registryOf({}));
      const queryClient = createQueryClient();
      const canEnter = pluginAudienceAccess(queryClient);
      const tree = () => (
        <QueryClientProvider client={queryClient}>
          <PluginRegistryProvider isCorePath={isCorePath}>
            <p>registry loaded</p>
          </PluginRegistryProvider>
        </QueryClientProvider>
      );
      const view = render(tree());
      await screen.findByText('registry loaded');
      await expect(canEnter('operator')).resolves.toBe(!allowed);

      doubles.session = { data: { user: { id: 'user-1' }, session: { activeOrganizationId: 'org-2' } } };
      view.rerender(tree());
      const answer = vi.fn();
      void canEnter('operator').then(answer);

      await vi.waitFor(() => expect(fetchHostContext).toHaveBeenCalledTimes(2));
      expect(answer).not.toHaveBeenCalled();

      resolveSecondAnswer(Response.json(after));

      await vi.waitFor(() => expect(answer).toHaveBeenCalledWith(allowed));
    },
  );

  it('stops a viewer whose staff fact turned false after the mount, before the page chunk loads', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let context = STAFF_CONTEXT;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(context)),
    );
    const queryClient = createQueryClient();
    const router = createHostRouter(createHost(), at('/items/1'), queryClient);
    mountPluginRouteTables(
      { ...mountOptions(router), canEnter: pluginAudienceAccess(queryClient) },
      registryOf({ [PLUGIN_ID]: routes }, 'staff'),
    );
    renderRouter(router, queryClient);
    await screen.findByText('Overview of Anvil');

    context = TENANT_CONTEXT;
    vi.setSystemTime(Date.now() + 61_000);
    await act(async () => {
      await router.navigate({ href: at('/items/1/history') });
    });

    expect(await screen.findByText('Page Not Found')).toBeInTheDocument();
    expect(screen.queryByText('Overview of Anvil')).not.toBeInTheDocument();
    expect(loadHistory).not.toHaveBeenCalled();
  });
});
