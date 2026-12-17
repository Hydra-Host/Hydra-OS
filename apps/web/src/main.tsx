import { authClient } from '@repo/auth/client';
import { setDocumentTitleSuffix } from '@repo/ui/hooks/use-document-title';
import { configureUiBrand } from '@repo/ui/lib/brand';
import { handleSkippedViewTransitions } from '@repo/ui/view-transition';
import { isRecord } from '@repo/utils';
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRouter, RouterProvider } from '@tanstack/react-router';
import { StrictMode } from 'react';
import ReactDOM from 'react-dom/client';

import { BootScreen } from './components/boot-screen';
import { NotFound } from './components/not-found';
import { activeOrganizationIdOf } from './hooks/use-active-organization-id';
import './hydraos.css';
import { tsr } from './lib/api';
import { BRAND, BRAND_ASCII, BRAND_NAME, HELPDESK_URL } from './lib/branding';
import { createMutationCache } from './lib/mutation-cache';
import { markSsoSessionRequired } from './lib/sso-session-required';
import {
  isCoreHostRoute,
  mountPluginRouteTables,
  pluginAudienceAccess,
  PluginRegistryProvider,
  pluginRouteAccess,
} from './plugin-host';
import type { PluginRegistry } from './plugin-host/registry';
import reportWebVitals from './reportWebVitals';
import { routeTree } from './routeTree.gen';

setDocumentTitleSuffix(BRAND_NAME);
configureUiBrand({ ...BRAND, ascii: BRAND_ASCII, name: BRAND_NAME, helpdeskUrl: HELPDESK_URL });

const queryClient: QueryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 1000 * 60,
      retry: 1,
    },
  },
  // ts-rest resolves a 401 as data; caching it would keep serving the signed-out answer after sign-in.
  queryCache: new QueryCache({
    onSuccess: (data, query) => {
      if (isRecord(data) && data.status === 401) queryClient.removeQueries({ queryKey: query.queryKey, exact: true });
      markSsoSessionRequired(queryClient, data);
    },
    onError: (error) => markSsoSessionRequired(queryClient, error),
  }),
  mutationCache: createMutationCache(() => queryClient),
});

handleSkippedViewTransitions(document);

const router = createRouter({
  routeTree,
  defaultPreload: 'intent',
  defaultViewTransition: true,
  scrollRestoration: true,
  defaultStructuralSharing: true,
  defaultPreloadGcTime: 0,
  defaultPendingComponent: BootScreen,
  defaultPendingMs: 200,
  defaultNotFoundComponent: NotFound,
  context: {
    queryClient,
  },
});

const isCorePath = (path: string) => isCoreHostRoute(router.matchRoutes(path));

function activeOrganizationId(): string | undefined {
  const session: unknown = authClient.$store.atoms.session?.get();
  return isRecord(session) ? activeOrganizationIdOf(session.data) : undefined;
}

const pluginRouteMount = {
  router,
  parentRouteId: '/_app',
  canAccess: pluginRouteAccess(queryClient, activeOrganizationId),
  canEnter: pluginAudienceAccess(queryClient),
};

const mountPluginRoutes = (registry: PluginRegistry) => mountPluginRouteTables(pluginRouteMount, registry);

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
  interface StaticDataRouteOption {
    /** Crumb label(s); omit `path` on array items for a non-linked intermediate crumb. */
    breadcrumb?: string | ((loaderData: unknown) => string | Array<{ label: string; path?: string }>);
    description?: string | ((loaderData: unknown) => string);
    hideZoneHeader?: boolean;
    hideFacilityHeader?: boolean;
  }
}

const rootElement = document.getElementById('root');
if (rootElement && !rootElement.innerHTML) {
  const root = ReactDOM.createRoot(rootElement);
  root.render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <tsr.ReactQueryProvider>
          <PluginRegistryProvider fallback={<BootScreen />} isCorePath={isCorePath} onRegistry={mountPluginRoutes}>
            <RouterProvider router={router} />
          </PluginRegistryProvider>
        </tsr.ReactQueryProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

reportWebVitals(router, () => {
  const session: unknown = authClient.$store.atoms.session?.get();
  return isRecord(session) && isRecord(session.data);
});
