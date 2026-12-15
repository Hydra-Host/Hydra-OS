// compilePluginRoutes on a hub-shaped memory router: the table of the fixture plugin runs as nested routes below the
// app layout, beside the plugin splat. The fixture imports the route helpers by their package name.
import type { PluginRequiredPermission, PluginRouteTable } from '@hydrahost/plugin-sdk';
import type { AnyRouter } from '@tanstack/react-router';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { compilePluginRoutes } from '../compile-plugin-routes';

import {
  createHost,
  createHostRouter,
  createQueryClient,
  EDIT_PERMISSION,
  fetchItem,
  HISTORY_PERMISSION,
  historyLoader,
  itemGate,
  loadHistory,
  MOUNT,
  mounts,
  PLUGIN_ID,
  renderRouter,
  renders,
  resetFixture,
  routes,
} from './fixtures/route-table-plugin';

vi.mock('~/components/boot-screen', () => ({ BootScreen: () => 'booting' }));

type CanAccess = (permission: PluginRequiredPermission) => boolean | Promise<boolean>;
type CanEnter = () => boolean | Promise<boolean>;

const at = (path: string) => `${MOUNT}${path}`;

function start(
  href: string,
  canAccess: CanAccess = () => true,
  canEnter: CanEnter = () => true,
  rootRedirect?: string,
): AnyRouter {
  const queryClient = createQueryClient();
  const host = createHost();
  const compiled = compilePluginRoutes({
    pluginId: PLUGIN_ID,
    routes,
    getParentRoute: () => host.appRoute,
    canAccess,
    canEnter,
    rootRedirect,
  });
  if ('problems' in compiled) throw new Error(compiled.problems.join('; '));
  host.appRoute.addChildren([host.splatRoute, compiled.route]);
  const router = createHostRouter(host, href, queryClient);
  renderRouter(router, queryClient);
  return router;
}

async function go(router: AnyRouter, href: string): Promise<void> {
  await act(async () => {
    await router.navigate({ href });
  });
}

function problemsOf(table: PluginRouteTable, rootRedirect?: string): string[] {
  const compiled = compilePluginRoutes({
    pluginId: PLUGIN_ID,
    routes: table,
    getParentRoute: () => createHost().appRoute,
    canAccess: () => true,
    canEnter: () => true,
    rootRedirect,
  });
  return 'problems' in compiled ? compiled.problems : [];
}

const entry = (path: string): PluginRouteTable[number] => ({ kind: 'route', pluginId: PLUGIN_ID, path, options: {} });

const PUBLIC_PATH = '/ext/example/listings';

beforeEach(resetFixture);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('compilePluginRoutes', () => {
  it('keeps the layout mounted when the user moves between its child routes', async () => {
    const router = start(at('/items/1'));
    expect(await screen.findByText('Overview of Anvil')).toBeInTheDocument();
    expect(mounts.ItemLayout).toBe(1);

    await go(router, at('/items/1/edit'));
    expect(await screen.findByText('Edit item 1')).toBeInTheDocument();
    await go(router, at('/items/1'));
    expect(await screen.findByText('Overview of Anvil')).toBeInTheDocument();

    expect(mounts.ItemLayout).toBe(1);
    expect(mounts.ItemEdit).toBe(1);
    expect(mounts.ItemOverview).toBe(2);
  });

  it('runs the loader before the first render and hands its data to the layout and to a child', async () => {
    start(at('/items/1'));

    expect(await screen.findByRole('heading', { name: 'Anvil' })).toBeInTheDocument();
    expect(screen.getByText('Overview of Anvil')).toBeInTheDocument();
    expect(fetchItem).toHaveBeenCalledTimes(1);
    expect(renders).not.toHaveLength(0);
    expect(renders.filter((render) => render !== 'ItemLayout:Anvil')).toEqual([]);
  });

  it('shows the pending component while the loader runs', async () => {
    let release = () => {};
    itemGate.wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    start(at('/items/1'));

    expect(await screen.findByText('Loading item')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Anvil' })).not.toBeInTheDocument();
    await act(async () => {
      release();
      await Promise.resolve();
    });
    expect(await screen.findByRole('heading', { name: 'Anvil' })).toBeInTheDocument();
  });

  it('follows a redirect that the loader throws', async () => {
    const router = start(at('/items/stale'));

    expect(await screen.findByRole('heading', { name: 'Anvil' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(at('/items/1'));
  });

  it('follows a beforeLoad redirect and never mounts the page', async () => {
    const router = start(at('/items/locked/edit'));

    expect(await screen.findByText('Overview of Safe')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(at('/items/locked'));
    expect(mounts.ItemEdit).toBeUndefined();
  });

  it('redirects a splat route and keeps the rest of the path', async () => {
    const router = start(at('/old/2/edit'));

    expect(await screen.findByText('Edit item 2')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(at('/items/2/edit'));
  });

  it('validates the search and updates it without a remount', async () => {
    start(at('/items?page=nope'));

    expect(await screen.findByTestId('items-search')).toHaveTextContent('page:none');
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(screen.getByTestId('items-search')).toHaveTextContent('page:2'));
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    await waitFor(() => expect(screen.getByTestId('items-search')).toHaveTextContent('page:3'));
    expect(mounts.ItemsPage).toBe(1);
  });

  it('loads a lazy page only when the user opens it', async () => {
    const router = start(at('/items/1'));
    expect(await screen.findByText('Overview of Anvil')).toBeInTheDocument();
    expect(loadHistory).not.toHaveBeenCalled();

    await go(router, at('/items/1/history'));

    expect(await screen.findByText('History of item 1: created, renamed')).toBeInTheDocument();
    expect(loadHistory).toHaveBeenCalledTimes(1);
  });

  it('gives static data and loader data to useMatches', async () => {
    start(at('/items/1/edit'));
    await screen.findByText('Edit item 1');

    const crumbs = screen.getByRole('navigation', { name: 'breadcrumb' });
    expect([...crumbs.children].map((crumb) => crumb.textContent)).toEqual(['Anvil', 'Edit']);
  });

  it('renders the not-found and the error component of the route whose loader threw', async () => {
    const router = start(at('/items/missing'));
    expect(await screen.findByText('Item missing was not found.')).toBeInTheDocument();

    await go(router, at('/items/broken'));

    expect(await screen.findByText('Item failed: the item store is down')).toBeInTheDocument();
  });

  it('refuses a route before its chunk loads when the permission is missing', async () => {
    const canAccess = vi.fn(() => false);
    const router = start(at('/items/1'), canAccess);
    await screen.findByText('Overview of Anvil');

    await go(router, at('/items/1/history'));

    expect(await screen.findByText("You don't have permission to open this page.")).toBeInTheDocument();
    expect(canAccess).toHaveBeenCalledWith(HISTORY_PERMISSION);
    expect(loadHistory).not.toHaveBeenCalled();
    expect(historyLoader).not.toHaveBeenCalled();
  });

  it('refuses a route that is not lazy before its beforeLoad runs when the permission is missing', async () => {
    const canAccess = vi.fn((permission: PluginRequiredPermission) => permission !== EDIT_PERMISSION);
    const router = start(at('/items/locked'), canAccess);
    await screen.findByText('Overview of Safe');

    await go(router, at('/items/locked/edit'));

    expect(await screen.findByText("You don't have permission to open this page.")).toBeInTheDocument();
    expect(canAccess).toHaveBeenCalledWith(EDIT_PERMISSION);
    expect(router.state.location.pathname).toBe(at('/items/locked/edit'));
    expect(mounts.ItemEdit).toBeUndefined();
  });

  it('links stay inside the plugin mount', async () => {
    const router = start(at('/items/1'));
    await screen.findByText('Overview of Anvil');
    expect(screen.getByRole('link', { name: 'Edit item' })).toHaveAttribute('href', at('/items/1/edit'));
    expect(screen.getByRole('link', { name: 'History' })).toHaveAttribute('href', at('/items/1/history'));

    fireEvent.click(screen.getByRole('link', { name: 'Back to items' }));

    expect(await screen.findByRole('heading', { name: 'Items' })).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(at('/items'));
    expect(screen.getByRole('link', { name: 'Rocket' })).toHaveAttribute('href', at('/items/2'));
  });

  it('preloads a lazy page when the router asks for it', async () => {
    const router = start(at('/items/1'));
    await screen.findByText('Overview of Anvil');

    await act(async () => {
      await router.preloadRoute({ to: at('/items/1/history') });
    });

    expect(loadHistory).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe(at('/items/1'));
  });

  it('nests the compiled routes by path prefix', async () => {
    const router = start(at('/items/1'));
    await screen.findByText('Overview of Anvil');
    const idsAt = (path: string) => router.getMatchedRoutes(at(path))[0].map((route) => route.id);
    const layout = ['__root__', '/_app', `/_app${MOUNT}`, `/_app${MOUNT}/items/$itemId`];

    expect(idsAt('/items/1')).toEqual([...layout, `/_app${MOUNT}/items/$itemId/`]);
    expect(idsAt('/items/1/edit')).toEqual([...layout, `/_app${MOUNT}/items/$itemId/edit`]);
    expect(idsAt('/items/1/history')).toEqual([...layout, `/_app${MOUNT}/items/$itemId/history`]);
    expect(idsAt('/items')).toEqual(['__root__', '/_app', `/_app${MOUNT}`, `/_app${MOUNT}/items/`]);
  });

  it('leaves another plugin id on the splat route', async () => {
    start('/plugins/other/items/1');

    expect(await screen.findByText('splat page')).toBeInTheDocument();
    expect(fetchItem).not.toHaveBeenCalled();
  });

  it('shows the hub not-found page for a path below the mount with no entry', async () => {
    const router = start(at('/nope'));
    expect(await screen.findByText('Page Not Found')).toBeInTheDocument();
    expect(screen.queryByText('splat page')).not.toBeInTheDocument();

    await go(router, at('/items/1'));
    await screen.findByText('Overview of Anvil');
    await go(router, at('/items/1/nope'));
    expect(await screen.findByText('Page Not Found')).toBeInTheDocument();

    await go(router, MOUNT);
    expect(await screen.findByText('Page Not Found')).toBeInTheDocument();
    expect(screen.queryByText('splat page')).not.toBeInTheDocument();
  });

  it('returns problems and no route for a path with no leading slash, a dot segment and a duplicate path', () => {
    expect(problemsOf([entry('items')])).toEqual(['plugin "acme" route path "items" must start with "/"']);
    expect(problemsOf([entry('/items/../secrets')])).toEqual([
      'plugin "acme" route path "/items/../secrets" has a "." or ".." segment',
    ]);
    expect(problemsOf([entry('/items'), entry('/items/$itemId'), entry('/items')])).toEqual([
      'plugin "acme" declares the route path "/items" twice',
    ]);
    expect(problemsOf(routes)).toEqual([]);
  });

  it('sends the mount root to the public path with the search string, and renders a deeper path from its entry', async () => {
    const replace = vi.fn();
    vi.stubGlobal('location', { ...window.location, replace });
    start(
      at('?offerId=1'),
      () => true,
      () => true,
      PUBLIC_PATH,
    );

    await waitFor(() => expect(replace).toHaveBeenCalledWith(`${PUBLIC_PATH}?offerId=1`));
    expect(screen.queryByText('Page Not Found')).not.toBeInTheDocument();
    expect(screen.queryByText('splat page')).not.toBeInTheDocument();
    cleanup();
    replace.mockClear();

    start(
      at('/items/1'),
      () => true,
      () => true,
      PUBLIC_PATH,
    );
    expect(await screen.findByText('Overview of Anvil')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it('keeps the not-found page of a path with no entry beside a root redirect', async () => {
    start(
      at('/nope'),
      () => true,
      () => true,
      PUBLIC_PATH,
    );

    expect(await screen.findByText('Page Not Found')).toBeInTheDocument();
  });

  it('returns a problem for a table that declares the root path beside a public route', () => {
    expect(problemsOf([entry('/'), entry('/items')], PUBLIC_PATH)).toEqual([
      'plugin "acme" declares the route path "/" beside a public route',
    ]);
    expect(problemsOf([entry('/'), entry('/items')])).toEqual([]);
    expect(problemsOf(routes, PUBLIC_PATH)).toEqual([]);
  });

  it('awaits an async canAccess before it loads the page', async () => {
    let allow = (_allowed: boolean) => {};
    const decision = new Promise<boolean>((resolve) => {
      allow = resolve;
    });
    const canAccess = vi.fn(() => decision);
    const router = start(at('/items/1'), canAccess);
    await screen.findByText('Overview of Anvil');

    let navigation = Promise.resolve();
    act(() => {
      navigation = router.navigate({ href: at('/items/1/history') });
    });
    await waitFor(() => expect(canAccess).toHaveBeenCalledWith(HISTORY_PERMISSION));
    expect(loadHistory).not.toHaveBeenCalled();

    await act(async () => {
      allow(true);
      await navigation;
    });

    expect(await screen.findByText('History of item 1: created, renamed')).toBeInTheDocument();
    expect(loadHistory).toHaveBeenCalledTimes(1);
  });

  it('shows the hub not-found page and loads no page chunk for a viewer outside the audience', async () => {
    start(
      at('/items/1/history'),
      () => true,
      () => false,
    );

    expect(await screen.findByText('Page Not Found')).toBeInTheDocument();
    expect(screen.queryByText('splat page')).not.toBeInTheDocument();
    expect(loadHistory).not.toHaveBeenCalled();
    expect(historyLoader).not.toHaveBeenCalled();
    expect(fetchItem).not.toHaveBeenCalled();
  });

  it('asks canEnter again on each navigation', async () => {
    let inside = true;
    const canEnter = vi.fn(() => inside);
    const router = start(at('/items/1'), () => true, canEnter);
    await screen.findByText('Overview of Anvil');

    inside = false;
    await go(router, at('/items/1/history'));

    expect(await screen.findByText('Page Not Found')).toBeInTheDocument();
    expect(loadHistory).not.toHaveBeenCalled();
    expect(canEnter.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('awaits an async canEnter before a child beforeLoad runs', async () => {
    let allow = (_allowed: boolean) => {};
    const decision = new Promise<boolean>((resolve) => {
      allow = resolve;
    });
    const canAccess = vi.fn(() => true);
    const canEnter = vi.fn<CanEnter>(() => true);
    const router = start(at('/items/1'), canAccess, canEnter);
    await screen.findByText('Overview of Anvil');
    canEnter.mockClear();
    canEnter.mockReturnValue(decision);

    let navigation = Promise.resolve();
    act(() => {
      navigation = router.navigate({ href: at('/items/1/history') });
    });
    await waitFor(() => expect(canEnter).toHaveBeenCalled());
    expect(canAccess).not.toHaveBeenCalledWith(HISTORY_PERMISSION);
    expect(loadHistory).not.toHaveBeenCalled();

    await act(async () => {
      allow(true);
      await navigation;
    });

    expect(await screen.findByText('History of item 1: created, renamed')).toBeInTheDocument();
  });

  it('shows the route error when canEnter rejects', async () => {
    start(
      at('/items/1/history'),
      () => true,
      () => Promise.reject(new Error('Failed to fetch')),
    );

    expect(await screen.findByText('Something Went Wrong')).toBeInTheDocument();
    expect(screen.getByText('Failed to fetch')).toBeInTheDocument();
    expect(screen.queryByText('Page Not Found')).not.toBeInTheDocument();
    expect(loadHistory).not.toHaveBeenCalled();
  });

  it('keeps the permission gate of an entry inside the audience', async () => {
    const router = start(
      at('/items/1'),
      () => false,
      () => true,
    );
    await screen.findByText('Overview of Anvil');

    await go(router, at('/items/1/history'));

    expect(await screen.findByText("You don't have permission to open this page.")).toBeInTheDocument();
  });
});
