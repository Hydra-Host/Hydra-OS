import type { PluginRequiredPermission } from '@hydrahost/plugin-sdk';
import type { QueryClient } from '@tanstack/react-query';
import type { AnyRoute, AnyRouter } from '@tanstack/react-router';

import { holdsPermission, organizationPermissions, ORGANIZATIONS_QUERY } from '~/hooks/organizations-query';
import { NO_AUDIENCE_FACTS, PLUGIN_HOST_CONTEXT_QUERY, viewerAudienceFacts } from '~/hooks/plugin-host-context-query';
import { permissionOrganizationId } from '~/hooks/use-permission-organization-id';
import { tsr } from '~/lib/api';

import { compilePluginRoutes } from './compile-plugin-routes';
import { contributionAllowed } from './contribution-permission';
import { audienceAllows, type PluginAudience } from './plugin-audience';
import { publicPathOfPlugin } from './public-routes';
import type { PluginRegistry } from './registry';

// setRoutes, buildRouteTree and resolvePathCache are public members of the router that its docs do not list. Its own
// route hot reload makes the same three calls, and no other host file may name them.
type MountRouter = Pick<AnyRouter, 'setRoutes' | 'buildRouteTree' | 'resolvePathCache' | 'invalidate' | 'routesById'>;

export interface PluginRouteMountOptions {
  router: MountRouter;
  parentRouteId: string;
  canAccess: (permission: PluginRequiredPermission) => boolean | Promise<boolean>;
  canEnter: (audience: PluginAudience) => boolean | Promise<boolean>;
}

const mounted = new WeakSet<AnyRoute>();

/** Replaces each plugin mount below the parent route with the tables of `registry`. */
export function mountPluginRouteTables(options: PluginRouteMountOptions, registry: PluginRegistry): void {
  const { router, parentRouteId, canAccess, canEnter } = options;
  const parent: AnyRoute | undefined = router.routesById[parentRouteId];
  if (!parent) {
    console.error(`[plugin-host] this router has no route "${parentRouteId}"; plugin route tables are not mounted`);
    return;
  }
  const children: AnyRoute[] = Array.isArray(parent.children) ? parent.children : [];
  const core = children.filter((child) => !mounted.has(child));
  const tables = [...registry.routes.values()].filter((entry) => entry.table.length > 0);
  if (core.length === children.length && tables.length === 0) return;

  if (typeof router.setRoutes !== 'function' || typeof router.buildRouteTree !== 'function') {
    console.error(
      '[plugin-host] this router build has no setRoutes or buildRouteTree; plugin route tables are not mounted',
    );
    return;
  }

  const mounts: AnyRoute[] = [];
  for (const { pluginId, table, audience } of tables) {
    const compiled = compilePluginRoutes({
      pluginId,
      routes: table,
      getParentRoute: () => parent,
      canAccess,
      canEnter: () => canEnter(audience),
      rootRedirect: publicPathOfPlugin(registry.publicRoutes, pluginId),
    });
    if ('problems' in compiled) {
      console.error(`[plugin-host] ${compiled.problems.join('; ')}; routes of plugin "${pluginId}" not mounted`);
      continue;
    }
    mounted.add(compiled.route);
    mounts.push(compiled.route);
  }

  const before = router.routesById;
  parent.addChildren([...core, ...mounts]);
  router.setRoutes(router.buildRouteTree());
  router.resolvePathCache.clear();
  // the router reads the route of each match that is still committed or cached, and throws when the id map has no
  // such route. A route that left the tree stays in the map, where no path matches it.
  for (const [id, route] of Object.entries(before)) {
    if (!(id in router.routesById)) router.routesById[id] = route;
  }
  // a location that was matched before this call is matched again, on the new routes
  void router.invalidate();
}

// ts-rest throws an answer that is not 2xx as the response object, and a failed fetch as an Error
function answerOrNone<T>(request: Promise<T>): Promise<T | undefined> {
  return request.catch((error: unknown) => {
    if (error instanceof Error) throw error;
    return undefined;
  });
}

/** Reads the permissions of the organization that the hub acts as, else of the active one, from the
 * `['organizations']` query, and waits while it loads. */
export function pluginRouteAccess(
  queryClient: QueryClient,
  activeOrganizationId: () => string | undefined,
): (permission: PluginRequiredPermission) => Promise<boolean> {
  const client = tsr.initQueryClient(queryClient);
  return async (permission) => {
    const [hostContext, response] = await Promise.all([
      answerOrNone(client.getPluginHostContext.ensureQueryData({ ...PLUGIN_HOST_CONTEXT_QUERY, retry: false })),
      answerOrNone(client.listOrganizations.ensureQueryData(ORGANIZATIONS_QUERY)),
    ]);
    const organizationId = permissionOrganizationId(
      viewerAudienceFacts(hostContext?.status === 200 ? hostContext.body : undefined),
      activeOrganizationId(),
    );
    if (organizationId === undefined) return false;
    const held = organizationPermissions(response?.body, organizationId);
    return contributionAllowed(permission, (resource, action) => holdsPermission(held, resource, action), false);
  };
}

/** Reads the audience facts of the viewer from the `['plugin-host-context']` query. An audience with no rule needs no
 * request. */
export function pluginAudienceAccess(queryClient: QueryClient): (audience: PluginAudience) => Promise<boolean> {
  const hostContext = tsr.initQueryClient(queryClient).getPluginHostContext;
  return async (audience) => {
    if (audienceAllows(audience, NO_AUDIENCE_FACTS)) return true;
    // retry off: a retry of the client default holds the navigation for its delay before the same answer
    const response = await answerOrNone(hostContext.fetchQuery({ ...PLUGIN_HOST_CONTEXT_QUERY, retry: false }));
    return audienceAllows(audience, viewerAudienceFacts(response?.status === 200 ? response.body : undefined));
  };
}
