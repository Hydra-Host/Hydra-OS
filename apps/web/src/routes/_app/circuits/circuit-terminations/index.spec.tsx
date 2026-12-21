// Proves the read-only terminations listing: its columns, URL pills and search reaching the request,
// no write buttons, and a row click opening the side panel. The ts-rest client is mocked.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { preloadRouteChunks } from '~/test/preload-route-chunks';

const { listCircuitTerminations, getCircuitTermination, emptyCatalog } = vi.hoisted(() => ({
  listCircuitTerminations: vi.fn(),
  getCircuitTermination: vi.fn(),
  emptyCatalog: { useQuery: vi.fn(() => ({ data: undefined })) },
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: object) => ({ options }),
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    listCircuitTerminations: { useQuery: listCircuitTerminations },
    getCircuitTermination: { useQuery: getCircuitTermination },
    getZones: emptyCatalog,
    listProviders: emptyCatalog,
    listProviderNetworks: emptyCatalog,
  },
}));

const termination = {
  id: '00000000-0000-4000-8000-000000000001',
  termSide: 'A',
  portSpeed: 10_000_000,
  upstreamSpeed: 1_000_000,
  xconnectId: 'XC-42',
  description: 'Meet-me room',
  circuitId: '00000000-0000-4000-8000-0000000000c1',
  circuit: {
    id: '00000000-0000-4000-8000-0000000000c1',
    cid: 'CKT-1',
    provider: { id: '00000000-0000-4000-8000-0000000000a1', name: 'Cogent' },
  },
  zoneId: '00000000-0000-4000-8000-0000000000b1',
  zone: { id: '00000000-0000-4000-8000-0000000000b1', name: 'AMS1', region: null },
  providerNetworkId: null,
  providerNetwork: null,
  cable: null,
  connectedEndpoint: null,
  pathStatus: null,
  occupied: false,
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-01T00:00:00Z'),
};

import { Route } from './index';

window.scrollTo = vi.fn();
vi.stubGlobal(
  'matchMedia',
  vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
);

await preloadRouteChunks(Route);
const CircuitTerminationsPage = Route.options.component;
if (!CircuitTerminationsPage) throw new Error('circuit-terminations route has no component');
const rootRoute = createRootRoute({ component: () => <CircuitTerminationsPage /> });

async function renderPage(initialSearch = '') {
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: [`/circuits/circuit-terminations${initialSearch}`] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const lastQuery = () =>
  (listCircuitTerminations.mock.calls.at(-1)?.[0] as { queryData: { query: Record<string, unknown> } }).queryData.query;

describe('CircuitTerminationsPage', () => {
  beforeEach(() => {
    listCircuitTerminations.mockReset().mockReturnValue({
      data: {
        status: 200,
        body: { data: [termination], meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } },
      },
      isPending: false,
      isLoading: false,
      isFetching: false,
    });
    getCircuitTermination.mockReset().mockReturnValue({ data: { status: 200, body: termination }, isPending: false });
  });

  it('shows the eight columns and no create, edit or delete button', async () => {
    await renderPage();

    expect(await screen.findByText('CKT-1')).toBeInTheDocument();
    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    for (const header of ['Circuit', 'Side', 'Provider', 'Provider network', 'Zone', 'Port speed']) {
      expect(headers.some((text) => text?.startsWith(header))).toBe(true);
    }
    expect(screen.getByText('Cogent')).toBeInTheDocument();
    expect(screen.getByText('AMS1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create|edit|delete/i })).not.toBeInTheDocument();
  });

  it('sends the URL pills and search with the list request', async () => {
    await renderPage('?filters=side:eq:A|circuit:eq:CKT-1&search=XC-42');

    await screen.findByText('Cogent');
    expect(lastQuery()).toMatchObject({ filters: 'side:eq:A|circuit:eq:CKT-1', search: 'XC-42' });
  });

  it('opens the side panel with the circuit link when a row is clicked', async () => {
    await renderPage();

    fireEvent.click(await screen.findByText('XC-42'));

    await waitFor(() =>
      expect(getCircuitTermination).toHaveBeenCalledWith(
        expect.objectContaining({ queryData: { params: { id: termination.id } } }),
      ),
    );
    expect(await screen.findByText('CKT-1 · A side')).toBeInTheDocument();
  });
});
