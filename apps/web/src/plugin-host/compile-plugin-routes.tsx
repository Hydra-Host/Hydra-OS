import {
  pluginPath,
  type PluginRequiredPermission,
  type PluginRouteDef,
  type PluginRouteEntry,
  type PluginRouteLoadArgs,
  type PluginRouteTable,
} from '@hydrahost/plugin-sdk';
import {
  createRoute,
  lazyRouteComponent,
  notFound,
  Outlet,
  useLocation,
  type AnyRoute,
  type ErrorComponentProps,
} from '@tanstack/react-router';

import { AccessDeniedCard } from '~/components/access-denied-card';
import { BootScreen } from '~/components/boot-screen';
import { NotFound } from '~/components/not-found';
import { RouteError } from '~/components/route-error';

import { withSearch } from './public-routes';
import { useLocationReplace } from './use-location-replace';

export class PluginAccessDeniedError extends Error {
  constructor(readonly permission: PluginRequiredPermission) {
    super(`missing permission ${permission.resource}:${permission.action}`);
  }
}

export class PluginAudienceDeniedError extends Error {
  constructor(readonly pluginId: string) {
    super(`plugin "${pluginId}" is outside the audience of the viewer`);
  }
}

// the same page as for a plugin that the registry skipped, so it does not confirm that the plugin exists
function MountError(props: ErrorComponentProps) {
  return props.error instanceof PluginAudienceDeniedError ? <NotFound /> : <RouteError {...props} />;
}

export interface CompilePluginRoutesOptions {
  pluginId: string;
  routes: PluginRouteTable;
  getParentRoute: () => AnyRoute;
  canAccess: (permission: PluginRequiredPermission) => boolean | Promise<boolean>;
  canEnter: () => boolean | Promise<boolean>;
  /** Public path that the mount root goes to. The table then cannot declare `/`. */
  rootRedirect?: string;
}

export type CompiledPluginRoutes = { route: AnyRoute } | { problems: string[] };

interface Node {
  route: AnyRoute;
  children: AnyRoute[];
}

// plugin code gets the three documented fields, not the whole router context
function loadArgs(ctx: PluginRouteLoadArgs<string>): PluginRouteLoadArgs<string> {
  return { params: ctx.params, context: ctx.context, location: ctx.location };
}

function compileEntry(
  entry: PluginRouteEntry,
  path: string,
  getParentRoute: () => AnyRoute,
  canAccess: CompilePluginRoutesOptions['canAccess'],
): AnyRoute {
  const permission = entry.kind === 'lazy' ? entry.eager.requiredPermission : entry.options.requiredPermission;

  let loaded: PluginRouteDef | undefined = entry.kind === 'route' ? entry : undefined;
  let loading: Promise<PluginRouteDef> | undefined;
  const load = async (): Promise<PluginRouteDef> => {
    if (loaded) return loaded;
    if (entry.kind === 'route') return entry;
    loading ??= entry.load().then((mod) => mod.Route);
    loaded = await loading;
    return loaded;
  };

  const gate = async (): Promise<void> => {
    if (!permission) return;
    if (!(await canAccess(permission))) throw new PluginAccessDeniedError(permission);
  };

  function EntryError(props: ErrorComponentProps) {
    if (props.error instanceof PluginAccessDeniedError) return <AccessDeniedCard />;
    const Custom = loaded?.options.errorComponent;
    return Custom ? <Custom error={props.error} reset={props.reset} /> : <RouteError {...props} />;
  }

  function EntryPending() {
    const Custom = loaded?.options.pendingComponent;
    return Custom ? <Custom /> : <BootScreen />;
  }

  function EntryNotFound() {
    const Custom = loaded?.options.notFoundComponent;
    return Custom ? <Custom /> : <NotFound />;
  }

  if (entry.kind === 'route') {
    return createRoute({
      getParentRoute,
      path,
      staticData: entry.options.staticData,
      validateSearch: entry.options.validateSearch,
      beforeLoad: async (ctx: PluginRouteLoadArgs<string>) => {
        await gate();
        await entry.options.beforeLoad?.(loadArgs(ctx));
      },
      loader: entry.options.loader
        ? (ctx: PluginRouteLoadArgs<string>) => entry.options.loader?.(loadArgs(ctx))
        : undefined,
      component: entry.options.component,
      pendingComponent: EntryPending,
      errorComponent: EntryError,
      // a route with no not-found component of its own leaves a thrown notFound() to the nearest route that has one
      notFoundComponent: entry.options.notFoundComponent ? EntryNotFound : undefined,
    });
  }

  return createRoute({
    getParentRoute,
    path,
    staticData: entry.eager.staticData,
    beforeLoad: async (ctx: PluginRouteLoadArgs<string>) => {
      await gate();
      const def = await load();
      await def.options.beforeLoad?.(loadArgs(ctx));
    },
    loader: async (ctx: PluginRouteLoadArgs<string>) => (await load()).options.loader?.(loadArgs(ctx)),
    component: lazyRouteComponent(async () => ({ default: (await load()).options.component ?? Outlet })),
    pendingComponent: EntryPending,
    errorComponent: EntryError,
    notFoundComponent: EntryNotFound,
  });
}

function tableProblems(pluginId: string, routes: PluginRouteTable, rootRedirect: string | undefined): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const { path } of routes) {
    if (path === '/' && rootRedirect !== undefined) {
      problems.push(`plugin "${pluginId}" declares the route path "/" beside a public route`);
    }
    if (!path.startsWith('/')) problems.push(`plugin "${pluginId}" route path "${path}" must start with "/"`);
    if (path.split('/').some((segment) => segment === '.' || segment === '..')) {
      problems.push(`plugin "${pluginId}" route path "${path}" has a "." or ".." segment`);
    }
    if (seen.has(path)) problems.push(`plugin "${pluginId}" declares the route path "${path}" twice`);
    seen.add(path);
  }
  return problems;
}

// the public path is under another layout, so the document loads again, as the route dispatcher does it
function RootRedirect({ to }: { to: string }) {
  const { searchStr } = useLocation();
  useLocationReplace(withSearch(to, searchStr));
  return null;
}

function parentLayoutOf(path: string, layouts: ReadonlyMap<string, Node>): string | undefined {
  const isIndex = path.endsWith('/');
  const own = isIndex ? path.slice(0, -1) : path;
  let best: string | undefined;
  for (const layout of layouts.keys()) {
    const isAncestor = own.startsWith(`${layout}/`) || (isIndex && own === layout);
    if (isAncestor && (best === undefined || layout.length > best.length)) best = layout;
  }
  return best;
}

/** One mount route `plugins/<id>` with the table below it, nested by path prefix as file routes are: `/a/$id` is the
 * layout of `/a/$id/x`, and `/a/$id/` is its index. A table with a bad path gives the problems and no route. */
export function compilePluginRoutes(options: CompilePluginRoutesOptions): CompiledPluginRoutes {
  const problems = tableProblems(options.pluginId, options.routes, options.rootRedirect);
  if (problems.length > 0) return { problems };

  const mount: Node = {
    route: createRoute({
      getParentRoute: options.getParentRoute,
      path: pluginPath(options.pluginId, ''),
      beforeLoad: async () => {
        if (!(await options.canEnter())) throw new PluginAudienceDeniedError(options.pluginId);
      },
      errorComponent: MountError,
      notFoundComponent: NotFound,
    }),
    children: [],
  };
  const layouts = new Map<string, Node>();
  const nodes: Node[] = [mount];

  // a layout is shorter than each path below it, so its node exists before a child looks for it
  const ordered = [...options.routes].sort((a, b) => a.path.length - b.path.length);
  for (const entry of ordered) {
    const parentPath = parentLayoutOf(entry.path, layouts);
    const parent = parentPath === undefined ? mount : (layouts.get(parentPath) ?? mount);
    const relative = entry.path.slice((parentPath ?? '').length + 1);
    const node: Node = {
      route: compileEntry(entry, relative === '' ? '/' : relative, () => parent.route, options.canAccess),
      children: [],
    };
    parent.children.push(node.route);
    nodes.push(node);
    if (!entry.path.endsWith('/')) layouts.set(entry.path, node);
  }

  const { rootRedirect } = options;
  if (rootRedirect !== undefined) {
    mount.children.push(
      createRoute({
        getParentRoute: () => mount.route,
        path: '/',
        component: () => <RootRedirect to={rootRedirect} />,
      }),
    );
  }

  // the router gives a path that no entry matches to the plugin splat route, so the mount takes each such path itself
  if (!options.routes.some((entry) => entry.path === '/$')) {
    mount.children.push(
      createRoute({
        getParentRoute: () => mount.route,
        path: '$',
        loader: () => {
          throw notFound();
        },
      }),
    );
  }

  for (const node of nodes) {
    if (node.children.length > 0) node.route.addChildren(node.children);
  }
  return { route: mount.route };
}
