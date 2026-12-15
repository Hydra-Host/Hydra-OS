import { useSession } from '@repo/auth/client';
import { notFound, useLocation } from '@tanstack/react-router';

import { BootScreen } from '~/components/boot-screen';
import { useActiveOrganizationId } from '~/hooks/use-active-organization-id';

import { PluginErrorBoundary } from './plugin-error-boundary';
import { usePluginRegistry } from './plugin-registry-provider';
import { publicRedirectFromPluginAppMount } from './public-routes';
import { useLocationReplace } from './use-location-replace';

interface Props {
  pluginId: string;
  splat: string;
}

export function PluginRouteDispatcher({ pluginId, splat }: Props) {
  const registry = usePluginRegistry();
  const { data: session } = useSession();
  const organizationId = useActiveOrganizationId();
  const location = useLocation();
  const publicHref = publicRedirectFromPluginAppMount(
    location.pathname,
    location.searchStr,
    registry.publicRoutes,
    registry.routes,
  );

  useLocationReplace(publicHref);

  if (publicHref) {
    return null;
  }

  const entry = registry.routes.get(pluginId);

  if (!entry) {
    throw notFound();
  }

  const Component = entry.route.component;
  return (
    <PluginErrorBoundary key={`${pluginId}:${splat}`} pluginId={pluginId}>
      <Component
        pluginId={pluginId}
        splat={splat}
        LoadingScreen={BootScreen}
        userEmail={session?.user?.email}
        organizationId={organizationId}
      />
    </PluginErrorBoundary>
  );
}
