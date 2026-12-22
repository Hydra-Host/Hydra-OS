// the plugins page shows the hub plugin status to the operator audience only, and the plugin pages list to all.
// the status query and the audience facts are stubs, and the status texts are the real shared functions.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PluginRegistry, RouteRegistryEntry } from '~/plugin-host/registry';

const state = vi.hoisted(
  (): {
    registry: PluginRegistry;
    isOperatorAudience: boolean;
    isAudiencePending: boolean;
    query: { data?: { status: number; body?: unknown }; isPending: boolean; isError: boolean };
    statusQueries: number;
    search: { plugin?: string };
    navigate: ReturnType<typeof vi.fn>;
  } => ({
    registry: { slots: new Map(), routes: new Map(), publicRoutes: [] },
    isOperatorAudience: false,
    isAudiencePending: false,
    query: { isPending: true, isError: false },
    statusQueries: 0,
    search: {},
    navigate: vi.fn(),
  }),
);

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: object) => ({ options, useSearch: () => state.search }),
  useNavigate: () => state.navigate,
  Link: ({ children, params }: { children: ReactNode; params: { pluginId: string } }) => (
    <a href={`/plugins/${params.pluginId}`}>{children}</a>
  ),
}));

vi.mock('~/plugin-host/plugin-registry-provider', () => ({
  usePluginRegistry: () => state.registry,
}));

vi.mock('~/hooks/use-viewer-audience-facts', () => ({
  useViewerAudienceFacts: () => ({
    isOperatorAudience: state.isOperatorAudience,
    isPending: state.isAudiencePending,
  }),
}));

vi.mock('~/lib/api', async () => ({
  tsr: {
    ...(await import('./-status/__test__/management-fixture')).tsrStub,
    getPluginStatus: {
      useQuery: () => {
        state.statusQueries += 1;
        return state.query;
      },
    },
    getPluginSettings: { useQuery: () => ({ isPending: false, isError: true }) },
  },
}));

import { api, MANAGEMENT, PENDING, resetApi, setManagement } from './-status/__test__/management-fixture';
import { STATUS } from './-status/__test__/status-fixture';
import { Route } from './index';

function rootPage(pluginId: string, label: string, description?: string): RouteRegistryEntry {
  const route = { label, description, component: () => null };
  return { pluginId, route, table: [], audience: 'tenant' };
}

function renderPage() {
  const Page = Route.options.component;
  if (!Page) throw new Error('the plugins route has no component');
  return render(<Page />);
}

beforeEach(() => {
  state.registry = { slots: new Map(), routes: new Map(), publicRoutes: [] };
  state.isOperatorAudience = false;
  state.isAudiencePending = false;
  state.query = { isPending: true, isError: false };
  state.statusQueries = 0;
  state.search = {};
  state.navigate = vi.fn();
  resetApi();
});

describe('PluginsIndex', () => {
  it('shows a viewer outside the operator audience the plugin pages and never asks for the status', () => {
    state.registry.routes.set('hello-world', rootPage('hello-world', 'Hello', 'A greeting page'));

    renderPage();

    expect(screen.getByRole('link', { name: /Hello/ })).toHaveAttribute('href', '/plugins/hello-world');
    expect(screen.getByText('A greeting page')).toBeInTheDocument();
    expect(screen.queryByText('Needs attention')).not.toBeInTheDocument();
    expect(state.statusQueries).toBe(0);
  });

  it('renders each plugin page as a themed card inside its link', () => {
    state.registry.routes.set('hello-world', rootPage('hello-world', 'Hello', 'A greeting page'));

    renderPage();

    const card = screen.getByRole('link', { name: /Hello/ }).querySelector('[data-slot="card"]');
    expect(card).not.toBeNull();
    expect(card).toHaveTextContent('A greeting page');
  });

  it('shows neither description while the audience of the viewer is unknown', () => {
    state.isAudiencePending = true;

    renderPage();

    expect(screen.queryByText('The plugins this hub runs, their contracts and their grants.')).not.toBeInTheDocument();
    expect(screen.getAllByText('Installed plugins that contribute a root page.')).toHaveLength(1);
    expect(state.statusQueries).toBe(0);
  });

  it('keeps the empty text when no plugin contributes a root page', () => {
    renderPage();

    expect(screen.getByText(/No plugins with root routes are installed/)).toBeInTheDocument();
  });

  it('shows the operator audience the plugin list beside the instance overview', () => {
    state.isOperatorAudience = true;
    state.query = { data: { status: 200, body: STATUS }, isPending: false, isError: false };

    renderPage();

    expect(screen.getByRole('button', { name: 'Overview' })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('heading', { name: 'Needs attention · 2' })).toBeInTheDocument();
    expect(screen.getByText('Plugin SDK').parentElement).toHaveTextContent('1.7.0');
    expect(screen.getByText('geocoder-c provides a contract that geocoder-a holds')).toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Contracts', 'Grants']);
    expect(screen.getByRole('separator', { name: 'Resize the plugin list' })).toBeInTheDocument();
  });

  it('shows the pane of the plugin in the search parameter in place of the overview', () => {
    state.isOperatorAudience = true;
    state.query = { data: { status: 200, body: STATUS }, isPending: false, isError: false };
    state.registry.routes.set('geocoder-a', rootPage('geocoder-a', 'Geocoder'));
    state.search = { plugin: 'geocoder-a' };

    renderPage();

    expect(screen.getByRole('heading', { name: 'geocoder-a' })).toBeInTheDocument();
    expect(
      screen.getByText('@acme/geocoder-a@2.0.0 · installed in operator root · on in operator file'),
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Geocoder (tenant)' })).toHaveAttribute('href', '/plugins/geocoder-a');
    expect(screen.getByRole('button', { name: /^geocoder-a/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByText('Plugin SDK')).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('puts the plugin id in the search parameter when a list entry is selected', () => {
    state.isOperatorAudience = true;
    state.query = { data: { status: 200, body: STATUS }, isPending: false, isError: false };

    renderPage();
    fireEvent.click(screen.getByRole('button', { name: /^geocoder-b/ }));

    expect(state.navigate).toHaveBeenCalledWith({ to: '/plugins', search: expect.any(Function) });
    const search: unknown = state.navigate.mock.calls[0]?.[0]?.search;
    if (typeof search !== 'function') throw new Error('navigate got no search updater');
    expect(search({ tab: 'contracts' })).toEqual({ tab: 'contracts', plugin: 'geocoder-b' });
  });

  it('clears the search parameter when the overview entry is selected', () => {
    state.isOperatorAudience = true;
    state.query = { data: { status: 200, body: STATUS }, isPending: false, isError: false };
    state.search = { plugin: 'geocoder-a' };

    renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Overview' }));

    const search: unknown = state.navigate.mock.calls[0]?.[0]?.search;
    if (typeof search !== 'function') throw new Error('navigate got no search updater');
    expect(search({ plugin: 'geocoder-a' })).toEqual({ plugin: undefined });
  });

  it.each([
    ['is off', { ...STATUS, management: 'off' }],
    ['is not reported', STATUS],
  ])('asks for no management state and shows no change set when management %s', (_name, status) => {
    state.isOperatorAudience = true;
    state.query = { data: { status: 200, body: status }, isPending: false, isError: false };
    state.search = { plugin: 'geocoder-a' };
    setManagement({ ...MANAGEMENT, bootedRevision: 11, restartRequired: true, pending: PENDING });

    renderPage();

    expect(api.managementQueries).toBe(0);
    expect(screen.queryByRole('region', { name: 'Pending plugin config changes' })).not.toBeInTheDocument();
    expect(screen.queryByText('Restart required.')).not.toBeInTheDocument();
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['Overview', 'Contracts', 'Grants']);
  });

  it('shows the change set bar and the banners above the panes when the hub takes config edits', () => {
    state.isOperatorAudience = true;
    state.query = {
      data: { status: 200, body: { ...STATUS, management: 'config' } },
      isPending: false,
      isError: false,
    };
    setManagement({ ...MANAGEMENT, bootedRevision: 11, restartRequired: true, pending: PENDING });

    renderPage();

    const bar = screen.getByRole('region', { name: 'Pending plugin config changes' });
    const banner = screen.getByText('Restart required.');
    const heading = screen.getByRole('heading', { name: 'Needs attention · 2' });
    expect(bar.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(banner.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('opens the pending changes after a rollback from the History tab of a plugin', async () => {
    state.isOperatorAudience = true;
    state.query = {
      data: { status: 200, body: { ...STATUS, management: 'config' } },
      isPending: false,
      isError: false,
    };
    state.search = { plugin: 'geocoder-a' };
    setManagement({ ...MANAGEMENT, pending: PENDING });
    api.rollback.mockResolvedValue({ status: 200, body: { ...MANAGEMENT, pending: PENDING } });

    renderPage();
    const tab = screen.getByRole('tab', { name: 'History' });
    fireEvent.click(tab);
    await waitFor(() => expect(tab).toHaveAttribute('aria-selected', 'true'));
    fireEvent.click(screen.getByRole('button', { name: 'Roll back to revision 11' }));
    fireEvent.click(screen.getByRole('button', { name: 'Prepare the rollback' }));

    expect(await screen.findByRole('dialog')).toHaveTextContent('Pending changes');
  });

  it('shows a viewer outside the operator audience no plugin pane for a search parameter', () => {
    state.search = { plugin: 'geocoder-a' };

    renderPage();

    expect(screen.queryByRole('heading', { name: 'geocoder-a' })).not.toBeInTheDocument();
    expect(state.statusQueries).toBe(0);
  });

  it('tells the operator audience when the hub refuses or fails the status request', () => {
    state.isOperatorAudience = true;
    state.query = { data: { status: 403, body: { message: 'Forbidden' } }, isPending: false, isError: false };

    renderPage();

    expect(screen.getByText('Plugin status is not available')).toBeInTheDocument();
    expect(screen.queryByText('Needs attention')).not.toBeInTheDocument();
  });
});
