import type { QueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import type { PluginRawSearch, PluginRequiredPermission } from './slots';

// the helper types of this file stay inline: a named helper would be an untagged declaration in the stable api shape

/** One string for each `$name` segment and `_splat` for `$`. Omit `TSegments`, the segments so far. @experimental */
export type PluginPathParams<
  TPath extends string,
  TSegments extends string = never,
> = TPath extends `${infer Head}/${infer Rest}`
  ? PluginPathParams<Rest, TSegments | Head>
  : {
      [
        K in TSegments | TPath extends infer TSegment
          ? TSegment extends `$${infer Name}`
            ? Name extends ''
              ? '_splat'
              : Name
            : never
          : never
      ]: K extends '_splat' ? string | undefined : string;
    };

/** @experimental */
export interface PluginRouteContext {
  queryClient: QueryClient;
}

/** @experimental */
export interface PluginRouteLocation {
  pathname: string;
  search: PluginRawSearch;
  href: string;
}

/** @experimental */
export interface PluginRouteLoadArgs<TPath extends string> {
  params: PluginPathParams<TPath>;
  context: PluginRouteContext;
  location: PluginRouteLocation;
}

/** @experimental */
export interface PluginBreadcrumbItem {
  label: string;
  /** Omit for a crumb that is not a link. */
  path?: string;
}

/** @experimental */
export interface PluginRouteStaticData {
  breadcrumb?: string | ((loaderData: unknown) => string | PluginBreadcrumbItem[]);
  description?: string | ((loaderData: unknown) => string);
}

/** @experimental */
export interface PluginRouteErrorProps {
  error: unknown;
  reset(): void;
}

/** A search type that names a key needs `validateSearch`: without it `useSearch` returns the raw search.
 * @experimental */
export type PluginRouteOptions<TPath extends string, TSearch, TLoaderData> = {
  staticData?: PluginRouteStaticData;
  // method syntax keeps the parameters bivariant, so one table holds routes with different paths and search types
  beforeLoad?(args: PluginRouteLoadArgs<TPath>): void | Promise<void>;
  loader?(args: PluginRouteLoadArgs<TPath>): TLoaderData | Promise<TLoaderData>;
  component?: () => ReactNode;
  pendingComponent?: () => ReactNode;
  errorComponent?: (props: PluginRouteErrorProps) => ReactNode;
  notFoundComponent?: () => ReactNode;
  /** The host checks it before `beforeLoad`, the loader and a lazy page chunk. */
  requiredPermission?: PluginRequiredPermission;
} & (PluginRawSearch extends Required<TSearch> // Required: an index signature satisfies an optional key like `tab?: string`
  ? { validateSearch?(search: PluginRawSearch): TSearch }
  : { validateSearch(search: PluginRawSearch): TSearch });

/** `path` is below `/plugins/<id>`, in file-route id form: `/asns/$asnId` is the layout of `/asns/$asnId/sessions`,
 * and a trailing `/` is the index. The host nests the entries by path prefix. @experimental */
export interface PluginRouteDef<TPath extends string = string, TSearch = unknown, TLoaderData = unknown> {
  kind: 'route';
  pluginId: string;
  path: TPath;
  options: PluginRouteOptions<TPath, TSearch, TLoaderData>;
}

/** A route with the hooks that its page calls. `useNavigate` stays on this route and changes its search.
 * @experimental */
export interface PluginRouteHandle<TPath extends string, TSearch, TLoaderData> extends PluginRouteDef<
  TPath,
  TSearch,
  TLoaderData
> {
  useParams(): PluginPathParams<TPath>;
  useSearch(): TSearch;
  useLoaderData(): Awaited<TLoaderData>;
  useNavigate(): (options: { search?: TSearch | ((prev: TSearch) => TSearch); replace?: boolean }) => Promise<void>;
}

/** A route whose page module loads on the first match. `eager` holds what the host needs before the chunk loads.
 * @experimental */
export interface PluginLazyRoute<TPath extends string = string> {
  kind: 'lazy';
  pluginId: string;
  path: TPath;
  eager: Pick<PluginRouteOptions<TPath, unknown, unknown>, 'staticData' | 'requiredPermission'>;
  load(): Promise<{ Route: PluginRouteDef<TPath> }>;
}

/** @experimental */
export type PluginRouteEntry = PluginRouteDef | PluginLazyRoute;

/** @experimental */
export type PluginRouteTable = readonly PluginRouteEntry[];

/** @experimental */
export function defineRoutes<const TTable extends PluginRouteTable>(routes: TTable): TTable {
  return routes;
}

/** The link targets of a table: each path, with the trailing `/` of an index removed. @experimental */
export type PluginLinkPath<TTable extends PluginRouteTable> = TTable[number]['path'] extends infer TPath extends string
  ? TPath extends `${infer Head}/`
    ? Head extends ''
      ? '/'
      : Head
    : TPath
  : never;

/** The hrefs of a link target: a `$name` or a `$` segment is any string. @experimental */
export type PluginHrefPath<TPath extends string> = TPath extends `${infer Head}/${infer Rest}`
  ? `${Head extends `$${string}` ? string : Head}/${PluginHrefPath<Rest>}`
  : TPath extends `$${string}`
    ? string
    : TPath;

/** `params` is required exactly when the path has a `$name` or a `$` segment. @experimental */
export type PluginLinkTarget<TPaths extends string> = {
  [TPath in TPaths]: {
    to: TPath;
    search?: PluginRawSearch;
    replace?: boolean;
  } & (keyof PluginPathParams<TPath> extends never ? { params?: undefined } : { params: PluginPathParams<TPath> });
}[TPaths];

/** @experimental */
export type PluginLinkProps<TPaths extends string> = PluginLinkTarget<TPaths> & {
  className?: string;
  children?: ReactNode;
};

/** A target with no `to` stays on the current route and changes its search. @experimental */
export type PluginNavigateTarget<TPaths extends string> =
  | PluginLinkTarget<TPaths>
  | { to?: undefined; search: PluginRawSearch | ((prev: PluginRawSearch) => PluginRawSearch); replace?: boolean };

/** `href` leaves the routes of the plugin. @experimental */
export type PluginRedirectTarget<TPaths extends string> =
  | PluginLinkTarget<TPaths>
  | { href: string; replace?: boolean };
