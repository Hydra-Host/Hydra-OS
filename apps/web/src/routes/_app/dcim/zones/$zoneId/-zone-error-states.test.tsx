// Proves the zone layout, the zone DHCP prefix page and the zone registration-tokens card tell a
// genuine 404 apart from a 401 or a dead network. Real ts-rest hooks over a stubbed fetch; the zone
// route's loader is stubbed out because loader-path failures render the router error boundary instead.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { preloadRouteChunks } from '~/test/preload-route-chunks';

vi.mock('~/hooks/use-permissions', () => ({
  usePermissions: () => ({
    permissions: new Set<string>(),
    can: () => true,
    gate: () => ({ visible: true, disabled: false }),
    isLoading: false,
  }),
}));
vi.mock('~/hooks/use-is-instance-operator', () => ({
  useIsInstanceOperator: () => ({ isInstanceOperator: true, isPending: false }),
}));
vi.mock('~/components/tags-editor', () => ({ TagsEditor: () => <div>tags editor</div> }));
vi.mock('~/plugin-host/use-plugin-detail-tabs', () => ({ usePluginDetailTabs: () => [] }));
vi.mock('~/components/prefix-dhcp-config-card', () => ({ PrefixDhcpConfigCard: () => <div>dhcp config card</div> }));

import { tsr } from '~/lib/api';
import { ZONE_TABS } from './-zone-tabs';
import { Route as AccessRoute } from './access';
import { Route as PrefixRoute } from './dhcp/$prefixId';
import { Route as ZoneRoute } from './route';

const ZONE_ID = '11111111-1111-4111-8111-111111111111';
const PREFIX_ID = '22222222-2222-4222-8222-222222222222';
const ZONE_PATH = `/api/v1/zones/${ZONE_ID}`;
const TOKENS_PATH = `${ZONE_PATH}/registration-tokens`;
const PREFIX_PATH = `/api/v1/ipam/prefixes/${PREFIX_ID}`;

const rootRoute = createRootRoute({ component: Outlet, errorComponent: () => <p>Something Went Wrong</p> });
// Mounts the real routes under a bare root the way routeTree.gen.ts does, without the app shell.
Object.assign(ZoneRoute.options, {
  id: '/_app/dcim/zones/$zoneId',
  path: '/dcim/zones/$zoneId',
  getParentRoute: () => rootRoute,
  loader: () => ({ id: ZONE_ID, name: 'Test Zone' }),
});
Object.assign(AccessRoute.options, { path: '/access', getParentRoute: () => ZoneRoute });
Object.assign(PrefixRoute.options, {
  id: '/_app/dcim/zones/$zoneId/dhcp/$prefixId',
  path: '/dcim/zones/$zoneId/dhcp/$prefixId',
  getParentRoute: () => rootRoute,
});
const tabRoutes = ZONE_TABS.filter((tab) => tab.segment !== 'access').map((tab) =>
  createRoute({
    getParentRoute: () => ZoneRoute,
    path: tab.segment === '' ? '/' : tab.segment,
    component: () => <p>{`${tab.name} tab`}</p>,
  }),
);
const routeTree = rootRoute.addChildren([ZoneRoute.addChildren([...tabRoutes, AccessRoute]), PrefixRoute]);
await preloadRouteChunks(ZoneRoute, AccessRoute, PrefixRoute);

const fetchMock = vi.fn();
const answers = new Map<string, () => Promise<Response>>();

function nestError(status: number, message: string): Response {
  return new Response(JSON.stringify({ statusCode: status, message, error: message }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function answer(path: string, make: () => Promise<Response>) {
  answers.set(path, make);
}

const zoneBody = {
  id: ZONE_ID,
  name: 'Test Zone',
  organizationId: 'org-1',
  organization: { id: 'org-1', name: 'Test Org' },
  region: null,
  colocation: null,
  primaryAddress: null,
  shippingAddress: null,
  bridges: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const prefixBody = { id: PREFIX_ID, prefix: '10.20.0.0/24', zoneId: ZONE_ID };

async function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={queryClient}>
      <tsr.ReactQueryProvider>
        <RouterProvider router={router} />
      </tsr.ReactQueryProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  window.scrollTo = vi.fn();
  answers.clear();
  fetchMock.mockReset();
  fetchMock.mockImplementation((input: unknown) => {
    const { pathname } = new URL(String(input), 'http://localhost');
    const make = answers.get(pathname);
    return make ? make() : Promise.resolve(nestError(404, 'Not found'));
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function callsTo(path: string): number {
  return fetchMock.mock.calls.filter(([input]) => new URL(String(input), 'http://localhost').pathname === path).length;
}

describe('zone layout error discrimination', () => {
  it('shows the load-error copy and never the not-found copy when the session is dead', async () => {
    answer(ZONE_PATH, () => Promise.resolve(nestError(401, 'Unauthorized')));

    await renderAt(`/dcim/zones/${ZONE_ID}`);

    expect(await screen.findByText('Failed to load this zone. Try refreshing the page.')).toBeInTheDocument();
    expect(screen.queryByText('Zone not found.')).toBeNull();
  });

  it('shows the load-error copy when the request never reaches the hub', async () => {
    answer(ZONE_PATH, () => Promise.reject(new Error('network down')));

    await renderAt(`/dcim/zones/${ZONE_ID}`);

    expect(await screen.findByText('Failed to load this zone. Try refreshing the page.')).toBeInTheDocument();
    expect(screen.queryByText('Zone not found.')).toBeNull();
  });

  it('shows the not-found copy for a zone that does not exist, without retrying it', async () => {
    answer(ZONE_PATH, () => Promise.resolve(nestError(404, 'Zone not found')));

    await renderAt(`/dcim/zones/${ZONE_ID}`);

    expect(await screen.findByText('Zone not found.')).toBeInTheDocument();
    expect(screen.queryByText('Failed to load this zone. Try refreshing the page.')).toBeNull();
    expect(callsTo(ZONE_PATH)).toBe(1);
  });

  it('renders the zone header and the child tab for a live session', async () => {
    answer(ZONE_PATH, () => Promise.resolve(ok(zoneBody)));

    await renderAt(`/dcim/zones/${ZONE_ID}`);

    expect(await screen.findByText('Overview tab')).toBeInTheDocument();
    expect(screen.queryByText('Zone not found.')).toBeNull();
    expect(screen.queryByText('Failed to load this zone. Try refreshing the page.')).toBeNull();
  });
});

describe('zone dhcp prefix error discrimination', () => {
  it('shows the not-found copy for a prefix that does not exist', async () => {
    answer(PREFIX_PATH, () => Promise.resolve(nestError(404, 'Prefix not found')));

    await renderAt(`/dcim/zones/${ZONE_ID}/dhcp/${PREFIX_ID}`);

    expect(await screen.findByText('Prefix not found.')).toBeInTheDocument();
    expect(screen.queryByText('Failed to load this prefix. Try refreshing the page.')).toBeNull();
  });

  it('shows the load-error copy when the session is dead', async () => {
    answer(PREFIX_PATH, () => Promise.resolve(nestError(401, 'Unauthorized')));

    await renderAt(`/dcim/zones/${ZONE_ID}/dhcp/${PREFIX_ID}`);

    expect(await screen.findByText('Failed to load this prefix. Try refreshing the page.')).toBeInTheDocument();
    expect(screen.queryByText('Prefix not found.')).toBeNull();
  });

  it('shows the load-error copy when the request never reaches the hub', async () => {
    answer(PREFIX_PATH, () => Promise.reject(new Error('network down')));

    await renderAt(`/dcim/zones/${ZONE_ID}/dhcp/${PREFIX_ID}`);

    expect(await screen.findByText('Failed to load this prefix. Try refreshing the page.')).toBeInTheDocument();
    expect(screen.queryByText('Prefix not found.')).toBeNull();
  });

  it('renders the prefix without either error copy for a live session', async () => {
    answer(PREFIX_PATH, () => Promise.resolve(ok(prefixBody)));

    await renderAt(`/dcim/zones/${ZONE_ID}/dhcp/${PREFIX_ID}`);

    expect(await screen.findByText('10.20.0.0/24')).toBeInTheDocument();
    expect(screen.queryByText('Prefix not found.')).toBeNull();
    expect(screen.queryByText('Failed to load this prefix. Try refreshing the page.')).toBeNull();
  });
});

describe('zone registration tokens error discrimination', () => {
  beforeEach(() => {
    answer(ZONE_PATH, () => Promise.resolve(ok(zoneBody)));
  });

  it('shows an explicit failure instead of the empty table when the session is dead', async () => {
    answer(TOKENS_PATH, () => Promise.resolve(nestError(401, 'Unauthorized')));

    await renderAt(`/dcim/zones/${ZONE_ID}/access`);

    expect(await screen.findByText('Failed to load registration tokens.')).toBeInTheDocument();
    expect(screen.queryByText(`No registration tokens minted for ${zoneBody.name}.`)).toBeNull();
  });

  it('keeps the empty state when the token list itself answers 404', async () => {
    answer(TOKENS_PATH, () => Promise.resolve(nestError(404, 'Zone not found')));

    await renderAt(`/dcim/zones/${ZONE_ID}/access`);

    expect(await screen.findByText(`No registration tokens minted for ${zoneBody.name}.`)).toBeInTheDocument();
    expect(screen.queryByText('Failed to load registration tokens.')).toBeNull();
  });

  it('keeps the empty state for a live session with no tokens', async () => {
    answer(TOKENS_PATH, () => Promise.resolve(ok([])));

    await renderAt(`/dcim/zones/${ZONE_ID}/access`);

    expect(await screen.findByText(`No registration tokens minted for ${zoneBody.name}.`)).toBeInTheDocument();
    expect(screen.queryByText('Failed to load registration tokens.')).toBeNull();
  });
});
