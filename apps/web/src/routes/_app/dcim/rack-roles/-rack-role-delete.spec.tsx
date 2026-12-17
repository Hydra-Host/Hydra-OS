// Proves a refused rack role delete (409) leaves the dialog open and navigates nowhere.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, Outlet, RouterProvider } from '@tanstack/react-router';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { preloadRouteChunks } from '~/test/preload-route-chunks';

const ROLE_ID = '3ca5df81-e8e7-49a4-bdb2-f0cd2f2e2ca8';

const { deleteRole } = vi.hoisted(() => ({ deleteRole: vi.fn() }));

vi.mock('~/lib/api', async () => {
  const { useQuery } = await import('@tanstack/react-query');
  return {
    tsr: {
      getDcimRackRole: {
        useQuery: ({ queryKey }: { queryKey: unknown[] }) =>
          useQuery({
            queryKey,
            queryFn: () => Promise.resolve({ status: 200, body: { id: ROLE_ID, name: 'Compute' } }),
          }),
      },
      deleteDcimRackRole: { useMutation: () => ({ mutateAsync: deleteRole, isPending: false }) },
    },
  };
});
vi.mock('~/hooks/use-is-instance-operator', () => ({
  useIsInstanceOperator: () => ({ isInstanceOperator: true, isPending: false }),
}));

import { Route as RackRoleDeleteRoute } from './$roleId/delete';

async function renderDeleteRoute() {
  const rootRoute = createRootRoute({ component: Outlet });
  Object.assign(RackRoleDeleteRoute.options, {
    id: '/dcim/rack-roles/$roleId/delete',
    path: '/dcim/rack-roles/$roleId/delete',
    getParentRoute: () => rootRoute,
  });
  await preloadRouteChunks(RackRoleDeleteRoute);

  const router = createRouter({
    routeTree: rootRoute.addChildren([RackRoleDeleteRoute]),
    history: createMemoryHistory({ initialEntries: [`/dcim/rack-roles/${ROLE_ID}/delete`] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  return router;
}

describe('rack role delete dialog', () => {
  const unhandled = vi.fn();

  beforeEach(() => {
    window.scrollTo = vi.fn();
    deleteRole.mockReset();
    unhandled.mockReset();
    process.on('unhandledRejection', unhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', unhandled);
    cleanup();
  });

  it('stays on the dialog without an unhandled rejection when the delete is refused', async () => {
    deleteRole.mockRejectedValue({ status: 409, body: { message: 'Cannot delete rack role' } });
    const router = await renderDeleteRoute();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Rack Role' }));

    await waitFor(() => expect(deleteRole).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe(`/dcim/rack-roles/${ROLE_ID}/delete`);
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });

  it('returns to the list after a successful delete', async () => {
    deleteRole.mockResolvedValue({ status: 204 });
    const router = await renderDeleteRoute();

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Rack Role' }));

    await waitFor(() => expect(router.state.location.pathname).toBe('/dcim/rack-roles'));
  });
});
