// Proves a missing deployment redirects to the list with an ended notice, and a 500 still shows the error page.
// Mounts the real deployment layout and settings routes under a pathless _app root with a 60s React Query staleTime.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { deploymentQueryKey } from '~/lib/query-keys';
import type { PluginRegistry } from '~/plugin-host/registry';
import { preloadRouteChunks } from '~/test/preload-route-chunks';

const { getDeploymentById, deprovisionDeployment } = vi.hoisted(() => ({
  getDeploymentById: vi.fn(),
  deprovisionDeployment: vi.fn(),
}));

const registry: PluginRegistry = { slots: new Map(), routes: new Map(), publicRoutes: [] };

vi.mock('~/lib/api', () => ({
  tsr: {
    getDeploymentById: { query: getDeploymentById, useQuery: vi.fn() },
    updateDeploymentNickname: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    toggleDeploymentLock: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) },
    deprovisionDeployment: { useMutation: () => ({ mutateAsync: deprovisionDeployment, isPending: false }) },
  },
}));
vi.mock('~/hooks/use-device-events', () => ({ useDeploymentEvents: vi.fn() }));
vi.mock('~/hooks/use-permissions', () => ({
  usePermissions: () => ({ permissions: new Set<string>(), can: () => true, gate: vi.fn(), isLoading: false }),
}));
vi.mock('~/hooks/use-active-organization-id', () => ({ useActiveOrganizationId: () => 'org-1' }));
vi.mock('~/plugin-host/plugin-registry-provider', () => ({ usePluginRegistry: () => registry }));

import { Route as DeploymentRoute } from './route';
import { Route as SettingsRoute } from './settings';

const rootRoute = createRootRoute({
  component: Outlet,
  errorComponent: () => <p>Something Went Wrong</p>,
});
const appRoute = createRoute({
  getParentRoute: () => rootRoute,
  id: '_app',
  component: Outlet,
});
const deploymentsListRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/deployments',
  validateSearch: z.object({ unavailable: z.enum(['ended']).optional() }),
  component: function EndedDeploymentNotice() {
    const { unavailable } = deploymentsListRoute.useSearch();
    return <p>{unavailable === 'ended' ? 'That deployment is no longer active.' : 'Deployments list'}</p>;
  },
});
Object.assign(DeploymentRoute.options, {
  id: '/deployments/$deploymentId',
  path: '/deployments/$deploymentId',
  getParentRoute: () => appRoute,
});
Object.assign(SettingsRoute.options, {
  id: '/settings',
  path: '/settings',
  getParentRoute: () => DeploymentRoute,
});
const routeTree = rootRoute.addChildren([
  appRoute.addChildren([deploymentsListRoute, DeploymentRoute.addChildren([SettingsRoute])]),
]);
await preloadRouteChunks(DeploymentRoute);
await preloadRouteChunks(SettingsRoute);

const activeDeployment = {
  id: 'dep-1',
  status: { value: 'provisioned', label: 'Provisioned' },
  powerStatus: { value: 'Running', label: 'Running' },
  specs: {},
  customer: { deviceName: 'Test 1' },
  location: 'us-east',
  isLocked: false,
  scheduledInterruptionTime: null,
};

async function renderAt(path: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
  });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    defaultNotFoundComponent: () => <p>Page not found</p>,
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return { queryClient, router };
}

describe('deployment deep links', () => {
  beforeEach(() => {
    window.scrollTo = vi.fn();
    getDeploymentById.mockReset();
    deprovisionDeployment.mockReset();
  });
  afterEach(cleanup);

  it('redirects a missing deployment to the list with unavailable=ended', async () => {
    getDeploymentById.mockResolvedValue({ status: 404, body: { message: 'Not found' } });

    const { router } = await renderAt('/deployments/deadbeef-0000-0000-0000-000000000000');

    expect(router.state.location.pathname).toBe('/deployments');
    expect(router.state.location.search).toEqual({ unavailable: 'ended' });
  });

  it('still shows the error page when the deployment fails to load', async () => {
    getDeploymentById.mockResolvedValue({ status: 500, body: { message: 'boom' } });

    await renderAt('/deployments/d-1');

    expect(await screen.findByText('Something Went Wrong')).toBeInTheDocument();
  });

  it('evicts the cached deployment when ending a rental so revisiting the deep link shows the ended notice', async () => {
    let ended = false;
    let resolveInFlightPreEndFetch: ((value: { status: 200; body: typeof activeDeployment }) => void) | undefined;

    getDeploymentById.mockImplementation(() =>
      Promise.resolve(
        ended ? { status: 404, body: { message: 'Deployment not found' } } : { status: 200, body: activeDeployment },
      ),
    );

    const { queryClient, router } = await renderAt('/deployments/dep-1/settings');
    expect(await screen.findByText('Test 1')).toBeInTheDocument();

    deprovisionDeployment.mockImplementation(async () => {
      void queryClient
        .fetchQuery({
          queryKey: deploymentQueryKey('dep-1'),
          staleTime: 0,
          queryFn: () =>
            new Promise<{ status: 200; body: typeof activeDeployment }>((resolve) => {
              resolveInFlightPreEndFetch = resolve;
            }),
        })
        .catch(() => undefined);
      ended = true;
      return { status: 200, body: { message: 'Deprovisioning started' } };
    });

    fireEvent.click(screen.getByRole('button', { name: 'End Rental' }));
    const endButtons = await screen.findAllByRole('button', { name: 'End Rental' });
    fireEvent.click(endButtons[endButtons.length - 1]!);

    expect(await screen.findByText('Deployments list')).toBeInTheDocument();
    expect(resolveInFlightPreEndFetch).toBeDefined();
    await act(async () => {
      resolveInFlightPreEndFetch!({ status: 200, body: activeDeployment });
    });

    await act(async () => {
      await router.navigate({ to: '/deployments/$deploymentId', params: { deploymentId: 'dep-1' } });
    });

    expect(await screen.findByText('That deployment is no longer active.')).toBeInTheDocument();
    expect(screen.queryByText('Test 1')).toBeNull();
  });
});
