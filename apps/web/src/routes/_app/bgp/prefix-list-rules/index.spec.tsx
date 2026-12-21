// Proves the read-only rules listing: its columns, URL pills and search reaching the request,
// no write buttons, and a row click opening the side panel. The ts-rest client is mocked.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { preloadRouteChunks } from '~/test/preload-route-chunks';

const { listPrefixListRules, getPrefixListRule, emptyCatalog } = vi.hoisted(() => ({
  listPrefixListRules: vi.fn(),
  getPrefixListRule: vi.fn(),
  emptyCatalog: { useQuery: vi.fn(() => ({ data: undefined })) },
}));

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: object) => ({ options }),
}));

vi.mock('~/lib/api', () => ({
  tsr: {
    listPrefixListRules: { useQuery: listPrefixListRules },
    getPrefixListRule: { useQuery: getPrefixListRule },
    listPrefixLists: emptyCatalog,
  },
}));

const rule = {
  id: '00000000-0000-4000-8000-000000000001',
  action: 'deny',
  prefix: '10.0.0.0/8',
  ge: 24,
  le: 32,
  sequence: 20,
  prefixListId: '00000000-0000-4000-8000-0000000000a1',
  prefixList: { id: '00000000-0000-4000-8000-0000000000a1', name: 'customer-v4' },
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
const PrefixListRulesPage = Route.options.component;
if (!PrefixListRulesPage) throw new Error('prefix-list-rules route has no component');
const rootRoute = createRootRoute({ component: () => <PrefixListRulesPage /> });

async function renderPage(initialSearch = '') {
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: [`/bgp/prefix-list-rules${initialSearch}`] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const lastQuery = () =>
  (listPrefixListRules.mock.calls.at(-1)?.[0] as { queryData: { query: Record<string, unknown> } }).queryData.query;

describe('PrefixListRulesPage', () => {
  beforeEach(() => {
    listPrefixListRules.mockReset().mockReturnValue({
      data: {
        status: 200,
        body: { data: [rule], meta: { page: 1, pageSize: 50, totalItems: 1, totalPages: 1 } },
      },
      isPending: false,
      isLoading: false,
      isFetching: false,
    });
    getPrefixListRule.mockReset().mockReturnValue({ data: { status: 200, body: rule }, isPending: false });
  });

  it('shows the six columns and no create, edit or delete button', async () => {
    await renderPage();

    expect(await screen.findByText('customer-v4')).toBeInTheDocument();
    const headers = screen.getAllByRole('columnheader').map((header) => header.textContent);
    for (const header of ['Prefix list', 'Sequence', 'Action', 'Prefix', 'ge', 'le']) {
      expect(headers.some((text) => text?.startsWith(header))).toBe(true);
    }
    expect(screen.getByText('10.0.0.0/8')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /create|edit|delete/i })).not.toBeInTheDocument();
  });

  it('sends the URL pills and search with the list request', async () => {
    await renderPage('?filters=action:eq:deny|prefixList:eq:customer-v4&search=10.0.0');

    await screen.findByText('10.0.0.0/8');
    expect(lastQuery()).toMatchObject({ filters: 'action:eq:deny|prefixList:eq:customer-v4', search: '10.0.0' });
  });

  it('opens the side panel with the prefix list link when a row is clicked', async () => {
    await renderPage();

    fireEvent.click(await screen.findByText('10.0.0.0/8'));

    await waitFor(() =>
      expect(getPrefixListRule).toHaveBeenCalledWith(
        expect.objectContaining({ queryData: { params: { id: rule.id } } }),
      ),
    );
    expect(await screen.findByText('customer-v4 · Seq 20')).toBeInTheDocument();
  });
});
