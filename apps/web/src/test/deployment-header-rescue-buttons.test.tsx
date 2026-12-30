// Proves the deployment header disables both rescue controls while a provision or deprovision is in flight.
// Mounts the real deployment route under a memory router with the loader's query pre-seeded.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deploymentQueryKey } from '~/lib/query-keys';
import type { PluginRegistry } from '~/plugin-host/registry';
import { preloadRouteChunks } from '~/test/preload-route-chunks';

const registry: PluginRegistry = { slots: new Map(), routes: new Map(), publicRoutes: [] };

vi.mock('~/lib/api', () => ({
  tsr: { getDeploymentById: { query: () => Promise.reject(new Error('loader must read the seeded query')) } },
}));
vi.mock('~/hooks/use-permissions', () => ({
  usePermissions: () => ({ permissions: new Set<string>(), can: () => true, gate: vi.fn(), isLoading: false }),
}));
vi.mock('~/hooks/use-can-read-device-events', () => ({ useCanReadDeviceEvents: () => true }));
vi.mock('~/hooks/use-active-organization-id', () => ({ useActiveOrganizationId: () => 'org-1' }));
vi.mock('~/plugin-host/plugin-registry-provider', () => ({ usePluginRegistry: () => registry }));

const { Route: DeploymentRoute } = await import('../routes/_app/deployments/$deploymentId/route');

class StubEventSource {
  onmessage: ((event: MessageEvent) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {}
}

const rootRoute = createRootRoute({ component: Outlet });
Object.assign(DeploymentRoute.options, {
  id: '/deployments/$deploymentId',
  path: '/deployments/$deploymentId',
  getParentRoute: () => rootRoute,
});
const routeTree = rootRoute.addChildren([DeploymentRoute]);

// Under autoCodeSplitting the layout is a lazy chunk that pulls in the whole header; importing it here, outside
// any test timeout, keeps a slow chunk transform on a loaded runner from timing out the first test's router.load().
await preloadRouteChunks(DeploymentRoute);

function fixture(status: string, rescueOs?: string) {
  return {
    id: 'dep-1',
    status: { value: status, label: status },
    powerStatus: { value: 'Running', label: 'Running' },
    specs: { current_rescue_operating_system_name: rescueOs },
    customer: { deviceName: 'node-a' },
    location: 'us-east',
    isLocked: false,
    scheduledInterruptionTime: null,
  };
}

async function renderHeader(deployment: ReturnType<typeof fixture>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  queryClient.setQueryData(deploymentQueryKey('dep-1'), { status: 200, body: deployment });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    history: createMemoryHistory({ initialEntries: ['/deployments/dep-1'] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByText('node-a', undefined, { timeout: 5000 });
}

function expectDisabledButton(name: string) {
  const control = screen.getByRole('button', { name });
  expect(control).toBeDisabled();
  expect(control).not.toHaveAttribute('href');
  expect(screen.queryByRole('link', { name })).toBeNull();
}

describe('deployment header rescue controls', () => {
  beforeEach(() => {
    window.scrollTo = vi.fn();
    vi.stubGlobal('EventSource', StubEventSource);
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each(['provisioning', 'deprovisioning'])('disables Exit Rescue Mode while %s', async (status) => {
    await renderHeader(fixture(status, 'Rescue Live'));

    expectDisabledButton('Exit Rescue Mode');
  });

  it.each(['provisioning', 'deprovisioning'])('offers no enabled Rescue Mode link while %s', async (status) => {
    await renderHeader(fixture(status));

    expect(screen.queryByRole('link', { name: 'Rescue Mode' })).toBeNull();
  });

  it.each(['provisioned', 'failed', 'offline'])('links Rescue Mode to enter-rescue-mode when %s', async (status) => {
    await renderHeader(fixture(status));

    expect(screen.getByRole('link', { name: 'Rescue Mode' })).toHaveAttribute(
      'href',
      '/deployments/dep-1/enter-rescue-mode',
    );
  });

  it.each(['provisioned', 'failed', 'offline'])(
    'links Exit Rescue Mode to exit-rescue-mode when %s',
    async (status) => {
      await renderHeader(fixture(status, 'Rescue Live'));

      expect(screen.getByRole('link', { name: 'Exit Rescue Mode' })).toHaveAttribute(
        'href',
        '/deployments/dep-1/exit-rescue-mode',
      );
    },
  );
});
