import {
  CORE_SLOT_REPLACEABLE,
  CORE_SLOTS,
  type PluginFrontendManifest,
  type PluginFrontendModule,
  type PluginRoute,
} from '@hydrahost/plugin-sdk';
import frontendPluginsConfig from '@hydrahost/plugins-config/frontend';
import { type contract, createApiClient } from '@repo/api-client';
import { type ClientInferResponseBody } from '@ts-rest/core';

import { NO_AUDIENCE_FACTS, viewerAudienceFacts, type ViewerAudienceFacts } from '~/hooks/plugin-host-context-query';

import { type BindingRow, droppedByBinding } from './contract-groups';
import { audienceAllows, effectiveAudience, type PluginAudience } from './plugin-audience';
import { type CorePathMatcher, type PublicRouteRegistryEntry, validatePublicPluginRoutes } from './public-routes';

const api = createApiClient({ baseUrl: '' });

const CORE_SLOT_IDS: ReadonlySet<string> = new Set(CORE_SLOTS.map((slot) => slot.id));
const REPLACEABLE_SLOT_IDS: ReadonlySet<string> = new Set(
  Object.entries(CORE_SLOT_REPLACEABLE)
    .filter(([, replaceable]) => replaceable)
    .map(([slot]) => slot),
);

type FrontendKind = ClientInferResponseBody<typeof contract.getEnabledPlugins, 200>['frontendKinds'][string];

interface EnabledPlugins {
  ids: ReadonlySet<string>;
  frontendKinds: ReadonlyMap<string, FrontendKind>;
  // undefined when the hub predates the plugins field, so no version is compared
  hubVersions: ReadonlyMap<string, string> | undefined;
  bindings: readonly BindingRow[] | undefined;
}

async function fetchEnabledPlugins(): Promise<EnabledPlugins> {
  const res = await api.getEnabledPlugins();
  if (res.status !== 200) {
    throw new Error(`[plugin-host] unexpected status ${res.status} from /plugins/enabled`);
  }
  const { pluginIds, frontendKinds, plugins, bindings } = res.body;
  return {
    ids: new Set(pluginIds),
    frontendKinds: new Map(Object.entries(frontendKinds)),
    hubVersions: plugins === undefined ? undefined : new Map(plugins.map((plugin) => [plugin.id, plugin.version])),
    bindings,
  };
}

async function loadFrontendModule(
  plugin: Pick<PluginFrontendManifest, 'frontend'>,
  kind: FrontendKind,
): Promise<PluginFrontendModule> {
  switch (kind) {
    case 'bundled': {
      const mod = await plugin.frontend();
      return 'default' in mod ? mod.default : mod;
    }
  }
  // Compile error here means a frontend kind has no branch above.
  const unhandled: never = kind;
  throw new Error(`unsupported frontend kind "${String(unhandled)}"`);
}

async function fetchViewerFacts(): Promise<ViewerAudienceFacts> {
  try {
    const res = await api.getPluginHostContext();
    return res.status === 200 ? viewerAudienceFacts(res.body) : NO_AUDIENCE_FACTS;
  } catch {
    return NO_AUDIENCE_FACTS;
  }
}

export interface SlotRegistryEntry {
  pluginId: string;
  // typed by its slot id only at compile time, so each renderer narrows it
  contribution: unknown;
}

export interface RegionRegistryEntry {
  pluginId: string;
  // the replacing plugin's component for the whole slot; the renderer narrows it
  region: unknown;
}

export interface RouteRegistryEntry {
  pluginId: string;
  route: PluginRoute;
  table: NonNullable<PluginFrontendModule['routes']>;
  audience: PluginAudience;
}

export interface PluginRegistry {
  slots: Map<string, SlotRegistryEntry[]>;
  // absent in a registry built with no replacements
  regions?: Map<string, RegionRegistryEntry>;
  routes: Map<string, RouteRegistryEntry>;
  publicRoutes: PublicRouteRegistryEntry[];
}

export const EMPTY_PLUGIN_REGISTRY: PluginRegistry = {
  slots: new Map(),
  routes: new Map(),
  publicRoutes: [],
};

interface SlotRule {
  enabledPluginIds: ReadonlySet<string>;
  definers: ReadonlyMap<string, string>;
}

// read from the hydraos key, so a definer counts even when its module does not load for this viewer
function slotDefiners(): ReadonlyMap<string, string> {
  const definers = new Map<string, string>();
  for (const entry of frontendPluginsConfig) {
    for (const slot of entry.slots?.defines ?? []) definers.set(slot, entry.plugin.id);
  }
  return definers;
}

function slotDropReason(rule: SlotRule, slot: string, pluginId: string): string | undefined {
  if (CORE_SLOT_IDS.has(slot)) return undefined;
  const definer = rule.definers.get(slot);
  if (definer === undefined) return `plugin "${pluginId}" fills slot "${slot}", which no installed plugin defines`;
  if (!rule.enabledPluginIds.has(definer)) {
    return `plugin "${pluginId}" fills slot "${slot}", but plugin "${definer}", which defines it, is disabled`;
  }
  return undefined;
}

// the hub refuses two enabled replacers at boot, so a second one here means the hub and the web build disagree
function registerRegions(
  regions: Map<string, RegionRegistryEntry>,
  pluginId: string,
  declared: readonly string[],
  exported: Readonly<Record<string, unknown>>,
): void {
  for (const slot of Object.keys(exported)) {
    if (declared.includes(slot)) continue;
    console.warn(
      `[plugin-host] plugin "${pluginId}" exports a region for slot "${slot}", but its hydraos key does not declare the replacement; region dropped`,
    );
  }
  for (const slot of declared) {
    const region = exported[slot];
    const owner = regions.get(slot);
    if (!REPLACEABLE_SLOT_IDS.has(slot)) {
      console.warn(
        `[plugin-host] plugin "${pluginId}" replaces slot "${slot}", which core does not mark replaceable; replacement dropped`,
      );
    } else if (region === undefined) {
      console.warn(
        `[plugin-host] plugin "${pluginId}" replaces slot "${slot}" but exports no region for it; replacement dropped`,
      );
    } else if (owner !== undefined) {
      console.warn(
        `[plugin-host] plugins "${owner.pluginId}" and "${pluginId}" both replace slot "${slot}"; the replacement by "${pluginId}" is dropped`,
      );
    } else {
      regions.set(slot, { pluginId, region });
    }
  }
}

export async function loadPluginRegistry(isCorePath: CorePathMatcher): Promise<PluginRegistry> {
  const slots: PluginRegistry['slots'] = new Map();
  const routes: PluginRegistry['routes'] = new Map();
  const publicRoutes: PublicRouteRegistryEntry[] = [];
  const regions: Map<string, RegionRegistryEntry> = new Map();

  const [{ ids: enabledPluginIds, frontendKinds, hubVersions, bindings }, facts] = await Promise.all([
    fetchEnabledPlugins(),
    fetchViewerFacts(),
  ]);
  const rule: SlotRule = { enabledPluginIds, definers: slotDefiners() };

  for (const entry of frontendPluginsConfig) {
    const kind = frontendKinds.get(entry.plugin.id);
    if (kind === undefined) continue;
    const audience = effectiveAudience(entry.plugin);
    if (audience === undefined) {
      console.error(
        `[plugin-host] plugin "${entry.plugin.id}" declares the unknown audience "${String(entry.plugin.audience)}"; not loaded`,
      );
      continue;
    }
    if (!audienceAllows(audience, facts)) continue;
    const hubVersion = hubVersions?.get(entry.plugin.id);
    // a cached bundle can meet a newer hub during a rolling deploy, and halves from two builds must not mount together
    if (hubVersion !== undefined && hubVersion !== entry.plugin.version) {
      console.warn(
        `[plugin-host] plugin "${entry.plugin.id}" frontend ${entry.plugin.version} does not match hub ${hubVersion}; not loaded until the page reloads`,
      );
      continue;
    }
    try {
      const frontendModule = await loadFrontendModule(entry.plugin, kind);

      if (frontendModule.slots) {
        for (const [slot, contributions] of Object.entries(frontendModule.slots)) {
          if (!contributions) continue;
          const reason = slotDropReason(rule, slot, entry.plugin.id);
          if (reason !== undefined) {
            console.warn(`[plugin-host] ${reason}; contribution dropped`);
            continue;
          }
          // the hub logs this drop once at boot; on the web it is the expected state of every page load
          if (droppedByBinding(entry.plugin.id, slot, bindings)) continue;
          const list = slots.get(slot) ?? [];
          for (const contribution of contributions) {
            list.push({ pluginId: entry.plugin.id, contribution });
          }
          slots.set(slot, list);
        }
      }
      registerRegions(regions, entry.plugin.id, entry.slots?.replaces ?? [], frontendModule.regions ?? {});

      for (const route of frontendModule.publicRoutes ?? []) {
        publicRoutes.push({ pluginId: entry.plugin.id, route });
      }
      if (frontendModule.rootRoute) {
        routes.set(entry.plugin.id, {
          pluginId: entry.plugin.id,
          route: frontendModule.rootRoute,
          table: frontendModule.routes ?? [],
          audience,
        });
      } else if (frontendModule.routes) {
        console.error(`[plugin-host] plugin "${entry.plugin.id}" declares routes without a rootRoute; routes ignored`);
      }
    } catch (err) {
      console.error(`[plugin-host] failed to load frontend for plugin "${entry.plugin.id}":`, err);
    }
  }

  const validation = validatePublicPluginRoutes(publicRoutes, isCorePath);
  for (const error of validation.errors) {
    console.error(`[plugin-host] ${error}; affected plugin disabled`);
  }
  if (validation.invalidPluginIds.size === 0) {
    return { slots, regions, routes, publicRoutes };
  }

  for (const [slot, contributions] of slots) {
    const validContributions = contributions.filter(({ pluginId }) => !validation.invalidPluginIds.has(pluginId));
    if (validContributions.length === 0) {
      slots.delete(slot);
    } else {
      slots.set(slot, validContributions);
    }
  }
  for (const pluginId of validation.invalidPluginIds) {
    routes.delete(pluginId);
  }
  for (const [slot, region] of regions) {
    if (validation.invalidPluginIds.has(region.pluginId)) regions.delete(slot);
  }

  return {
    slots,
    regions,
    routes,
    publicRoutes: publicRoutes.filter(({ pluginId }) => !validation.invalidPluginIds.has(pluginId)),
  };
}
