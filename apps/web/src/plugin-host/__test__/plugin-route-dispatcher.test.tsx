import type { PluginRouteProps } from '@hydrahost/plugin-sdk';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PublicRouteRegistryEntry } from '../public-routes';
import type { PluginRegistry, RouteRegistryEntry } from '../registry';

const registry: PluginRegistry = { slots: new Map(), routes: new Map(), publicRoutes: [] };
const location = { pathname: '/plugins/demo', searchStr: '' };

vi.mock('../plugin-registry-provider', () => ({ usePluginRegistry: () => registry }));
vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  useLocation: () => location,
}));
vi.mock('@repo/auth/client', () => ({ useSession: () => ({ data: null }) }));
vi.mock('~/hooks/use-active-organization-id', () => ({ useActiveOrganizationId: () => 'org-1' }));
vi.mock('~/components/boot-screen', () => ({ BootScreen: () => 'booting' }));

const { PluginRouteDispatcher } = await import('../plugin-route-dispatcher');

const examplePublic: PublicRouteRegistryEntry = {
  pluginId: 'example',
  route: { path: '/ext/example/listings', layout: 'navbar', component: () => null },
};

function RootPage({ splat, organizationId }: PluginRouteProps) {
  return <div>{`root:${splat}:${organizationId}`}</div>;
}

function demoEntry(table: RouteRegistryEntry['table']): RouteRegistryEntry {
  return { pluginId: 'demo', route: { component: RootPage, label: 'Demo' }, table, audience: 'tenant' };
}

function stubReplace() {
  const replace = vi.fn();
  vi.stubGlobal('location', { ...window.location, replace });
  return replace;
}

afterEach(() => {
  registry.routes.clear();
  registry.publicRoutes.length = 0;
  location.pathname = '/plugins/demo';
  location.searchStr = '';
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('PluginRouteDispatcher', () => {
  it('renders the root route with the splat and the active organization', () => {
    registry.routes.set('demo', demoEntry([]));

    render(<PluginRouteDispatcher pluginId="demo" splat="settings/keys" />);

    expect(screen.getByText('root:settings/keys:org-1')).toBeInTheDocument();
  });

  it('renders the root route for a path that the table of the plugin declares', () => {
    const UserPage = vi.fn(() => <div>user</div>);
    registry.routes.set(
      'demo',
      demoEntry([{ kind: 'route', pluginId: 'demo', path: '/users/$userId', options: { component: UserPage } }]),
    );

    render(<PluginRouteDispatcher pluginId="demo" splat="users/42" />);

    expect(screen.getByText('root:users/42:org-1')).toBeInTheDocument();
    expect(UserPage).not.toHaveBeenCalled();
  });

  it('renders the root route below the mount root of a plugin that also has a public route', () => {
    const replace = stubReplace();
    registry.routes.set('example', { ...demoEntry([]), pluginId: 'example' });
    registry.publicRoutes.push(examplePublic);
    location.pathname = '/plugins/example/nested';

    render(<PluginRouteDispatcher pluginId="example" splat="nested" />);

    expect(screen.getByText('root:nested:org-1')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it('sends the mount root of a plugin with a root route and a public route to the public path', () => {
    const replace = stubReplace();
    registry.routes.set('example', { ...demoEntry([]), pluginId: 'example' });
    registry.publicRoutes.push(examplePublic);
    location.pathname = '/plugins/example';
    location.searchStr = '?offerId=1';

    const view = render(<PluginRouteDispatcher pluginId="example" splat="" />);

    expect(replace).toHaveBeenCalledWith('/ext/example/listings?offerId=1');
    expect(view.container).toBeEmptyDOMElement();
  });

  it('sends each path of a plugin with a public route and no root route to the public path', () => {
    const replace = stubReplace();
    registry.publicRoutes.push(examplePublic);
    location.pathname = '/plugins/example/nested';

    render(<PluginRouteDispatcher pluginId="example" splat="nested" />);

    expect(replace).toHaveBeenCalledWith('/ext/example/listings');
  });
});
