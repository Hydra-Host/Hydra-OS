import type { ComponentType } from 'react';

import type { PluginRouteTable } from './plugin-route';

/** Named extension points in the host UI. Stable surface: slots are never removed or renamed in a minor SDK release. */
export type ExtensionSlot =
  | 'dashboard-widget'
  | 'sidebar-nav'
  | 'public-navbar'
  | 'inventory-page-extras'
  | 'inventory-item-cta'
  | 'inventory-device-provision'
  | 'app-banner'
  | 'deployment-header-actions'
  | 'deployment-overview-cards'
  | 'organization-settings-extras'
  | 'app-header-actions'
  | 'entity-detail-tabs'
  | 'app-search';

export interface PluginRouteProps {
  pluginId: string;
  splat: string;
  /** Loading screen provided by the host. Render this while async data loads; omit or render nothing if absent. */
  LoadingScreen?: ComponentType;
  /** Signed-in user's email when a session exists; omit or empty for anonymous visitors. */
  userEmail?: string;
  /** Active organization id when a session exists. Key per-organization queries on it: the host's query cache
   * survives organization switches. */
  organizationId?: string;
}

export interface PluginRoute {
  component: ComponentType<PluginRouteProps>;
  label: string;
  description?: string;
}

/** Host layout for a public plugin SPA path. `navbar` is `_navbar-layout` (same chrome as `/inventory`). Authenticated plugin pages use `rootRoute`, not this. */
export type PluginPublicRouteLayout = 'navbar';

export interface PluginPublicRoute {
  component: ComponentType<PluginRouteProps>;
  /** Absolute product URL with no query/hash. The host disables plugins that collide with core or plugin routes. */
  path: string;
  layout: PluginPublicRouteLayout;
}

/** @experimental */
export type PluginRawSearch = Readonly<Record<string, unknown>>;

export interface PublicNavbarContribution {
  label: string;
  to: string;
  external?: boolean;
}

export interface DashboardWidgetContribution {
  component: ComponentType<{ pluginId: string }>;
  label?: string;
}

export interface PluginRequiredPermission {
  resource: string;
  action: string;
}

export type NavView = 'tenant' | 'operator';

export interface SidebarNavContribution {
  label: string;
  to: string;
  icon?: ComponentType<{ className?: string }>;
  section?: string;
  sectionIcon?: ComponentType<{ className?: string }>;
  external?: boolean;
  /** Open `to` in a popup window; an already-open window is never re-navigated, so its state survives
   * repeat clicks. Takes precedence over `external`. Defaults to `false`. */
  popup?: boolean;
  /** Hide this item unless the signed-in member holds the key. Omit to always show. */
  requiredPermission?: PluginRequiredPermission;
  /** List pages this item groups; the item stays active on each, and each page renders them as tabs. */
  tabs?: SidebarNavTab[];
  /** The nav view that lists this item. Default 'tenant'. */
  view?: NavView;
  /** Position inside its section, lowest first. An item without a rank sorts after every ranked item of the section,
   * in plugin order. */
  rank?: number;
  /** Position of this item's section among the sections of the view, lowest first; a section takes the lowest
   * `sectionRank` of its items. A section with none sorts after every ranked section, in plugin order. */
  sectionRank?: number;
}

export interface SidebarNavTab {
  label: string;
  to: string;
}

/** Geocoder result. All optional: the host writes only present keys, so a partial match never blanks a user-filled field. Field names mirror the zone address form. */
export interface ResolvedAddress {
  addressLineOne?: string;
  addressLineTwo?: string;
  city?: string;
  stateOrProvince?: string;
  postalCode?: string;
  countryCode?: string;
  latitude?: number;
  longitude?: number;
  timezone?: string;
}

export interface InventoryPageExtrasSlotProps {
  pluginId: string;
  category?: string;
  userEmail?: string;
  hasListings: boolean;
  isAuthenticated: boolean;
  /** True while session resolution is pending (`userEmail` may be missing for a signed-in visitor) — don't gate blocking surfaces on anonymity until settled. Absent = settled. */
  sessionPending?: boolean;
}

export interface InventoryPageExtrasContribution {
  component: ComponentType<InventoryPageExtrasSlotProps>;
}

export interface InventoryItemCtaDevice {
  name: string;
  gpuModel?: string | null;
  gpuCount?: number | null;
  cpuModel?: string | null;
  cpuCount?: number | null;
  cpuCoreCount?: number | null;
  memory?: number | null;
  ssdSize?: number | null;
  hddSize?: number | null;
  nvmeSize?: number | null;
}

export interface InventoryItemCtaSlotProps {
  pluginId: string;
  category?: string;
  userEmail?: string;
  device: InventoryItemCtaDevice;
}

export interface InventoryItemCtaContribution {
  component: ComponentType<InventoryItemCtaSlotProps>;
}

export interface InventoryDeviceProvisionSlotProps {
  pluginId: string;
  knownAccount: boolean;
  hasActiveInvite: boolean;
  category?: string;
  userEmail?: string;
  device: InventoryItemCtaDevice;
  deviceName: string;
  pending: boolean;
  disabled: boolean;
}

export interface InventoryDeviceProvisionContribution {
  component: ComponentType<InventoryDeviceProvisionSlotProps>;
}

/** Rendered above the page content on every authenticated app route. Contributions render `null` when they have nothing to say. */
export interface AppBannerSlotProps {
  /** Current route pathname, so a plugin can suppress its banner on its own pages without importing the router. */
  pathname: string;
  /** Active organization id. Key per-organization queries on it: the host's query cache survives organization switches. */
  organizationId: string;
}

export interface AppBannerSlotContribution {
  component: ComponentType<AppBannerSlotProps>;
}

/** Shared by both deployment slots. `deployment-header-actions` contributions render inline buttons (`size="sm"`) in the header action row; `deployment-overview-cards` contributions render a `Card` (or `null`) at the bottom of the overview page. */
export interface DeploymentSlotProps {
  deploymentId: string;
  /** Active organization id. Key per-organization queries on it: the host's query cache survives organization switches. */
  organizationId: string;
  deviceName: string;
  /** Deployment status value (e.g. `provisioned`, `failed`); null when the host hasn't resolved one. */
  status: string | null;
}

export interface DeploymentHeaderActionsContribution {
  component: ComponentType<DeploymentSlotProps>;
}

export interface DeploymentOverviewCardsContribution {
  component: ComponentType<DeploymentSlotProps>;
}

/** Rendered at the bottom of the customer organization settings page, after the host's Details card. Contributions render a `Card` (or `null`). */
export interface OrganizationSettingsExtrasSlotProps {
  /** Active organization id. Key per-organization queries on it: the host's query cache survives organization switches. */
  organizationId: string;
}

export interface OrganizationSettingsExtrasContribution {
  component: ComponentType<OrganizationSettingsExtrasSlotProps>;
}

/** Rendered in the app header actions group, before the notifications bell. */
export interface AppHeaderActionsSlotProps {
  /** The nav view the shell shows. */
  view: NavView;
  /** Active organization id. Key per-organization queries on it: the host's query cache survives organization switches. */
  organizationId: string;
}

export interface AppHeaderActionsContribution {
  component: ComponentType<AppHeaderActionsSlotProps>;
}

export type DetailTabEntity = 'device' | 'zone';

/** Rendered as one tab of the server page (`device`) or the zone page (`zone`). */
export interface EntityDetailTabSlotProps {
  entity: DetailTabEntity;
  /** Id of the device or zone that the page shows. */
  entityId: string;
  /** Active organization id. Key per-organization queries on it: the host's query cache survives organization switches. */
  organizationId: string;
}

/** Query key prefix under which the host caches each `applies` answer, followed by the plugin id. Invalidate it when
 * the plugin changes the answer, so the tab list follows. */
export const ENTITY_DETAIL_TAB_APPLIES_QUERY_KEY = 'plugin-detail-tab-applies';

export interface EntityDetailTabAppliesInput {
  /** Id of the device or zone that the page shows. */
  entityId: string;
  organizationId: string;
  /** Aborted when the page leaves the entity. */
  signal: AbortSignal;
}

/** The tab opens at `<page>/plugin/<pluginId>/<segment>`, after the host tabs, in registry order. A tab whose
 * `requiredPermission` the member does not hold is not listed. */
export interface EntityDetailTabsContribution {
  entity: DetailTabEntity;
  /** One URL segment: lower-case letters, digits and hyphens. */
  segment: string;
  label: string;
  component: ComponentType<EntityDetailTabSlotProps>;
  requiredPermission?: PluginRequiredPermission;
  /** Whether the tab belongs on this entity's page. Omit it for a tab every entity gets. The host lists the tab only
   * after a `true`: while the answer loads, on `false` and on a rejection the tab stays out. */
  applies?: (input: EntityDetailTabAppliesInput) => Promise<boolean>;
}

export interface AppSearchResult {
  label: string;
  /** The heading that the result sits under. Results of the same name merge into one group. */
  group: string;
  /** An internal path that starts with a single `/`. The host drops a result with any other link. */
  to: string;
  description?: string;
}

/** `load` runs when the query has two characters or more, and the host aborts `signal` when the query changes.
 * The header search shows the results in groups after the pages. */
export interface AppSearchContribution {
  load(query: string, options: { signal: AbortSignal }): Promise<readonly AppSearchResult[]>;
}

export interface SlotContributionMap {
  'dashboard-widget': DashboardWidgetContribution;
  'sidebar-nav': SidebarNavContribution;
  'public-navbar': PublicNavbarContribution;
  'inventory-page-extras': InventoryPageExtrasContribution;
  'inventory-item-cta': InventoryItemCtaContribution;
  'inventory-device-provision': InventoryDeviceProvisionContribution;
  'app-banner': AppBannerSlotContribution;
  'deployment-header-actions': DeploymentHeaderActionsContribution;
  'deployment-overview-cards': DeploymentOverviewCardsContribution;
  'organization-settings-extras': OrganizationSettingsExtrasContribution;
  'app-header-actions': AppHeaderActionsContribution;
  'entity-detail-tabs': EntityDetailTabsContribution;
  'app-search': AppSearchContribution;
}

// the component props stay inline: a named helper would be an untagged declaration in the stable api shape
/** @experimental Props of the plugin component that renders a whole replaced core slot. */
export type SlotRegionProps<K extends keyof SlotContributionMap> = Omit<
  SlotContributionMap[K] extends { component: ComponentType<infer P> } ? P : never,
  'pluginId'
> & {
  /** Id of the replacing plugin. */
  pluginId: string;
  /** The other plugins' contributions to the slot, in host order. */
  contributions: readonly SlotContributionEntry<K>[];
};

type PluginFrontendSlots = {
  // core keys use only stable types, so a change to an experimental slot type cannot narrow them
  slots?: { [K in ExtensionSlot]?: SlotContributionMap[K][] } & {
    [K in Exclude<SlotId, ExtensionSlot>]?: SlotContributions[K][];
  };
  /** @experimental Renderers for the core slots this plugin replaces. Its `hydraos` key lists each one under `frontend.slots.replaces`. */
  regions?: {
    [K in keyof SlotContributionMap]?: ComponentType<SlotRegionProps<K>>;
  };
  /** Nested routes below `/plugins/<id>`. The host mounts them as router routes and reads them only from a module
   * that has a `rootRoute`. @experimental */
  routes?: PluginRouteTable;
};

export type PluginFrontendModule = PluginFrontendSlots & {
  /** Authenticated page at `/plugins/:id` (host `_app` shell). Omit when the UI is public-only. */
  rootRoute?: PluginRoute;
  /** Public pages. `layout: 'navbar'` mounts on `_navbar-layout` via the host public-plugin splat. Beside a
   * `rootRoute`, the mount root `/plugins/:id` goes to the first public path. */
  publicRoutes?: PluginPublicRoute[];
};

export function defineFrontendModule(module: PluginFrontendModule): PluginFrontendModule {
  return module;
}

/** `<plugin-id>/<name>` keys that plugins add by declaration merging, each mapped to its contribution shape.
 * @experimental */
export interface PluginSlotContributions {} // eslint-disable-line @typescript-eslint/no-empty-object-type

/** @experimental */
export interface SlotContributions extends SlotContributionMap, PluginSlotContributions {}

/** @experimental */
export type SlotId = keyof SlotContributions & string;

/** Each kind with the interface that types its contributions. Only the keys form the union.
 * @experimental */
export type SlotKind = keyof {
  'nav.item': NavItemSlotContribution;
  page: PageSlotContribution<unknown>;
  block: BlockSlotContribution<unknown>;
  action: ActionSlotContribution<unknown>;
  provider: ProviderSlotContribution<unknown>;
  banner: BannerSlotContribution<unknown>;
  source: SourceSlotContribution<unknown, unknown>;
};

/** `nav.item`: data, not a component. The host renders the link and sorts by `rank`, lowest first.
 * @experimental */
export interface NavItemSlotContribution {
  label: string;
  to: string;
  rank?: number;
  external?: boolean;
  requiredPermission?: PluginRequiredPermission;
}

/** @experimental */
export interface PageSlotContribution<P> {
  label: string;
  component: ComponentType<P>;
}

/** @experimental */
export interface BlockSlotContribution<P> {
  component: ComponentType<P>;
  label?: string;
}

/** @experimental */
export interface ActionSlotContribution<P> {
  component: ComponentType<P>;
}

/** `provider`: the host renders one contribution, the one that the hub binds.
 * @experimental */
export interface ProviderSlotContribution<P> {
  component: ComponentType<P>;
}

/** @experimental */
export interface BannerSlotContribution<P> {
  component: ComponentType<P>;
}

/** `source`: a function, not a component. The host calls each contribution and renders what it returns.
 * @experimental */
export interface SourceSlotContribution<Q, R> {
  load(query: Q, options: { signal: AbortSignal }): Promise<readonly R[]>;
}

/** @experimental */
export interface SlotDefinition<Id extends string = string, Kind extends SlotKind = SlotKind> {
  id: Id;
  kind: Kind;
  description: string;
}

/** `id` is a `<plugin-id>/<name>` key of `PluginSlotContributions` for a plugin slot. A core slot keeps its bare id.
 * @experimental */
export function defineSlot<
  const Id extends Extract<SlotId, `${string}/${string}` | ExtensionSlot>,
  const Kind extends SlotKind,
>(definition: SlotDefinition<Id, Kind>): SlotDefinition<Id, Kind> {
  return definition;
}

/** @experimental */
export interface SlotContributionEntry<K extends SlotId> {
  pluginId: string;
  contribution: SlotContributions[K];
}

/** `read` returns the accepted contributions for one slot. The host provides it through `SlotContributionsContext`.
 * @experimental */
export interface SlotContributionsReader {
  read<K extends SlotId>(slot: K): readonly SlotContributionEntry<K>[];
}
