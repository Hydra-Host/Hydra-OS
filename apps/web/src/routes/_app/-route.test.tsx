// Proves where the app shell puts the strict SSO notice: over the page content, apart from the header and the sidebar.
// The shell renders in a memory router with its data hooks and its side components replaced.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router';
import { act, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { useDocumentTitle } from '@repo/ui/hooks/use-document-title';

import { markSsoSessionRequired } from '~/lib/sso-session-required';
import { preloadRouteChunks } from '~/test/preload-route-chunks';

vi.mock('@tanstack/react-router', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@tanstack/react-router')>()),
  createFileRoute: () => (options: object) => ({ options }),
}));

vi.mock('@repo/auth/client', () => ({
  signOut: vi.fn(),
  useSession: () => ({
    data: {
      session: { activeOrganizationId: 'org-a' },
      user: { id: 'user-1', name: 'Ada Member', email: 'ada@acme.test' },
    },
    isPending: false,
    refetch: vi.fn(),
  }),
}));

const navState = vi.hoisted(() => ({ view: 'tenant', available: false }));

vi.mock('~/lib/api', () => {
  const mutation = { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) };
  const organizations = [
    { id: 'org-a', name: 'Strict Org', role: 'Member', tenantType: 'DemandCustomer' },
    { id: 'org-b', name: 'Other Org', role: 'Member', tenantType: 'DemandCustomer' },
  ];
  return {
    tsr: {
      useQueryClient: () => ({ clear: vi.fn(), invalidateQueries: vi.fn() }),
      listOrganizations: {
        useQuery: () => ({ data: { status: 200, body: { data: organizations } }, isPending: false }),
      },
      listMyInvitations: { useQuery: () => ({ data: { status: 200, body: { data: [] } } }) },
      getZones: { useQuery: () => ({ data: { status: 200, body: { data: [] } } }) },
      acceptMyInvitation: mutation,
      setActiveOrganization: mutation,
      rejectMyInvitation: mutation,
    },
  };
});

vi.mock('~/hooks/use-active-organization-id', () => ({ useActiveOrganizationId: () => 'org-a' }));
vi.mock('~/hooks/use-viewer-audience-facts', () => ({
  useViewerAudienceFacts: () => ({ isOperatorAudience: false, isStaff: false, isPending: false }),
}));
vi.mock('~/hooks/use-nav-view', () => ({ useNavView: () => ({ view: navState.view, setView: vi.fn() }) }));
vi.mock('~/hooks/use-permissions', () => ({ usePermissions: () => ({ can: () => true, isLoading: false }) }));
vi.mock('~/hooks/use-requires-two-factor-setup', () => ({
  useRequiresTwoFactorSetup: () => ({ isPending: false, requiresSetup: false }),
}));
vi.mock('~/plugin-host', () => ({
  PluginSlot: () => null,
  publicRedirectFromPluginAppMount: () => null,
  usePluginRegistry: () => ({ slots: new Map(), publicRoutes: [] }),
}));
vi.mock('~/plugin-host/build-plugin-sections', () => ({
  buildPluginSections: () => [],
  resolvePluginNav: () => ({ available: navState.available, operatorSections: [] }),
}));
vi.mock('~/lib/nav', () => ({ buildAppNav: () => [] }));
vi.mock('~/components/notifications-bell', () => ({ NotificationsBell: () => null }));
vi.mock('~/components/app-search', () => ({
  AppSearch: () => null,
  AppSearchProvider: ({ children }: { children: ReactNode }) => children,
  AppSearchTrigger: () => null,
}));
vi.mock('./-components/app-sidebar', () => ({
  AppSidebar: ({ operatorViewActive }: { operatorViewActive: boolean }) => (
    <nav data-testid="app-sidebar" data-operator-active={operatorViewActive} />
  ),
}));
vi.mock('@repo/ui/bottom-bar', async () => {
  const { createContext } = await import('react');
  return { ApiMonitorContext: createContext(null), BottomBar: () => null, useApiMonitorProvider: () => null };
});
vi.mock('@repo/ui/theme-selector', () => ({ ThemeSelector: () => null }));
vi.mock('@repo/ui/components/page-description', () => ({ PageDescription: () => null }));
vi.mock('@repo/ui/components/breadcrumb-typewriter', () => ({ BreadcrumbTypewriter: () => null }));
vi.mock('@repo/ui/hooks/use-navigation-shortcuts', () => ({ useNavigationShortcuts: () => undefined }));

import { Route } from './route';

vi.stubGlobal(
  'matchMedia',
  vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
);

await preloadRouteChunks(Route);
const AppLayout = Route.options.component;
if (!AppLayout) throw new Error('app layout route has no component');
function PageContent() {
  useDocumentTitle('Servers', 'BoSS');
  return <div data-testid="page-content" />;
}

const rootRoute = createRootRoute({ component: () => <AppLayout /> });
const pageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: '/',
  component: PageContent,
});
const routeTree = rootRoute.addChildren([pageRoute]);

const refusal = { status: 403, body: { statusCode: 403, message: 'x', error: 'SSO_SESSION_REQUIRED' } };

async function renderShell() {
  const queryClient = new QueryClient();
  const router = createRouter({ routeTree, history: createMemoryHistory({ initialEntries: ['/'] }) });
  await router.load();
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByTestId('page-content');
  return queryClient;
}

async function renderShellWithNotice() {
  const queryClient = await renderShell();
  act(() => markSsoSessionRequired(queryClient, refusal));
  return screen.findByRole('alert');
}

describe('app shell with the strict SSO notice', () => {
  it('puts the notice in the region of the page content', async () => {
    const notice = await renderShellWithNotice();

    const region = notice.parentElement;
    expect(region).toContainElement(screen.getByTestId('page-content'));
    expect(region).toHaveClass('relative');
    expect(notice).toHaveClass('absolute', 'inset-0');
  });

  it('keeps the organization menu, the sidebar trigger and the sidebar outside the region that the notice covers', async () => {
    const notice = await renderShellWithNotice();

    const region = notice.parentElement;
    for (const control of [
      screen.getByRole('button', { name: 'Organization and account menu' }),
      screen.getByRole('button', { name: 'Toggle Sidebar' }),
      screen.getByTestId('app-sidebar'),
    ]) {
      expect(region).not.toContainElement(control);
    }
  });

  it('makes the page content inert only while the notice covers it', async () => {
    const queryClient = await renderShell();
    expect(screen.getByTestId('page-content').closest('[inert]')).toBeNull();

    act(() => markSsoSessionRequired(queryClient, refusal));
    const notice = await screen.findByRole('alert');

    const inertRegion = screen.getByTestId('page-content').closest('[inert]');
    expect(inertRegion).not.toBeNull();
    expect(inertRegion).not.toContainElement(notice);
  });
});

describe('app shell operator view indicator', () => {
  beforeEach(() => {
    navState.view = 'tenant';
    navState.available = false;
  });

  function shell() {
    return screen.getByTestId('app-sidebar').closest('[data-nav-view]');
  }

  it('marks the shell, the sidebar and the title in the operator view', async () => {
    navState.view = 'operator';
    navState.available = true;
    await renderShell();

    expect(shell()).toHaveAttribute('data-nav-view', 'operator');
    expect(screen.getByTestId('app-sidebar')).toHaveAttribute('data-operator-active', 'true');
    expect(document.title).toBe('Operator · Servers | BoSS');
  });

  it('keeps the tenant view plain on a viewer who has an operator view', async () => {
    navState.view = 'tenant';
    navState.available = true;
    await renderShell();

    expect(shell()).toHaveAttribute('data-nav-view', 'tenant');
    expect(screen.getByTestId('app-sidebar')).toHaveAttribute('data-operator-active', 'false');
    expect(document.title).toBe('Servers | BoSS');
  });

  it('renders nothing for a viewer without an operator view even when operator is stored', async () => {
    navState.view = 'operator';
    navState.available = false;
    await renderShell();

    expect(shell()).toHaveAttribute('data-nav-view', 'tenant');
    expect(screen.getByTestId('app-sidebar')).toHaveAttribute('data-operator-active', 'false');
    expect(document.title).toBe('Servers | BoSS');
  });
});
