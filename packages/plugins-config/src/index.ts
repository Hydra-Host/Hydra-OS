import { Logger } from '@nestjs/common';
import { createRequire } from 'node:module';

import { type AssembledRegistry, assemblePluginsConfig, staticallyDisabled } from './assemble.js';
import { pluginCandidates } from './candidates.js';
import { dependencyNames, discoverPackages, type PluginLoadLogger } from './discover.js';
import { aliasForceBoss, FORCE_BOSS_LABELS } from './edition-env.js';
import type { LoadedHydraosConfig, PluginManagement } from './hydraos-config.js';
import type { PluginLayerDocument, PluginLayerSnapshotFile } from './layer-document.js';
import { annotateDatabaseLayerError, parseDbLayerSwitch, readLayerSnapshot } from './layer-snapshot.js';
import { assertHubCopies } from './operator-root.js';
import {
  assertContractBindings as assertBindingTable,
  type ContractBindingLogger,
  type ContractBindingTable,
} from './resolve-contracts.js';
import {
  assertCapabilityGrants as assertGrantTable,
  type CapabilityGrantTable,
  type PluginCapabilities,
} from './resolve-grants.js';
import { buildSettingsDocument, type PluginSettingsDocument } from './settings-document.js';
import { SHARED_PACKAGES } from './shared.js';

export {
  DATABASE_LAYER_SPEC,
  EMPTY_LAYER_DOCUMENT,
  PLUGIN_MANAGEMENT_VALUES,
  pluginLayerDocumentSchema,
  pluginLayerSnapshotFileSchema,
  pluginLayerSnapshotSchema,
} from './layer-document.js';
export type {
  PluginLayerDocument,
  PluginLayerSnapshot,
  PluginLayerSnapshotFile,
  PluginManagement,
} from './layer-document.js';
export {
  annotateDatabaseLayerError,
  databaseLayerHint,
  parseDbLayerSwitch,
  readLayerSnapshot,
  writeLayerSnapshot,
} from './layer-snapshot.js';
export type { DbLayerSwitch } from './layer-snapshot.js';
export { ContractBindingError } from './resolve-contracts.js';
export type { BindingReason, ContractBindingRow, ContractBindingTable, ContractProblem } from './resolve-contracts.js';
export { CapabilityGrantError } from './resolve-grants.js';
export type { CapabilityGrantTable, PluginCapabilities } from './resolve-grants.js';
export { settingCredentialsProblem, settingGuardsSecret, settingValueProblem } from './setting-value-problem.js';
export { withoutUrlCredentials } from './settings-document.js';
export type { PluginSettingsDocument, PluginSettingsField } from './settings-document.js';
export type { PluginGrantRow } from './status.js';

const logger = new Logger('plugins-config');
const ownRequire = createRequire(import.meta.url);
const SILENT: ContractBindingLogger = { warn: () => undefined, log: () => undefined };

export function loadPluginsConfig(
  requireFn: NodeJS.Require = ownRequire,
  options: { strict?: boolean; omitDatabaseLayer?: boolean; logger?: PluginLoadLogger } = {},
): AssembledRegistry {
  const log = options.logger ?? logger;
  const env = aliasForceBoss(process.env, (spec) => requireFn.resolve(spec));
  if (env !== process.env) {
    log.warn(
      `HH_FORCE_BOSS is deprecated; use HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED=false and HYDRAOS_BASE_PRESET=${env.HYDRAOS_BASE_PRESET}`,
    );
  }
  const loaded: { snapshot?: PluginLayerSnapshotFile } = {};
  try {
    return assembleRegistry(env, requireFn, options, loaded, log);
  } catch (error) {
    const revision = loaded.snapshot?.revision ?? undefined;
    if (revision === undefined || !loadsWithoutDatabaseLayer(env, requireFn, options)) throw error;
    throw annotateDatabaseLayerError(error, revision);
  }
}

function loadsWithoutDatabaseLayer(
  env: NodeJS.ProcessEnv,
  requireFn: NodeJS.Require,
  options: { strict?: boolean },
): boolean {
  try {
    assembleRegistry(env, requireFn, { ...options, omitDatabaseLayer: true }, {}, SILENT);
    return true;
  } catch {
    return false;
  }
}

function assembleRegistry(
  env: NodeJS.ProcessEnv,
  requireFn: NodeJS.Require,
  options: { strict?: boolean; omitDatabaseLayer?: boolean },
  loaded: { snapshot?: PluginLayerSnapshotFile },
  log: PluginLoadLogger,
): AssembledRegistry {
  const databaseLayer = (): PluginLayerDocument | undefined => {
    if (options.omitDatabaseLayer === true || parseDbLayerSwitch(env).mode === 'off') return undefined;
    try {
      loaded.snapshot = readLayerSnapshot(env);
    } catch (error) {
      throw annotateDatabaseLayerError(error);
    }
    const { snapshot } = loaded;
    return snapshot !== undefined && 'layer' in snapshot ? snapshot.layer : undefined;
  };
  const { config, candidates } = pluginCandidates({ env, requireFn, logger: log, databaseLayer });
  logLoadedConfig(config, log);
  const { snapshot } = loaded;
  if (snapshot !== undefined && 'layer' in snapshot) {
    log.log?.(`plugin config database layer: revision ${snapshot.revision}`);
  }
  const { root } = candidates;
  const packages = discoverPackages({
    ...candidates,
    staticallyDisabled: options.strict === true ? undefined : staticallyDisabled(config, env),
  });
  if (root !== undefined) {
    assertHubCopies(root, requireFn, SHARED_PACKAGES);
    log.log?.(`operator root ${root.dir}: ${dependencyNames(root.packageJson).length} package(s)`);
  }
  const registry = assemblePluginsConfig({
    packages,
    config,
    env,
    logger: log,
    ...(env === process.env ? {} : { overlayLabels: FORCE_BOSS_LABELS }),
  });
  if (snapshot === undefined) return registry;
  const snapshotRead = { ...registry, snapshotRead: true };
  if (!('layer' in snapshot)) return snapshotRead;
  return { ...snapshotRead, status: { ...registry.status, databaseRevision: snapshot.revision } };
}

function logLoadedConfig(config: LoadedHydraosConfig, log: PluginLoadLogger): void {
  if (config.file !== undefined) log.log?.(`loaded hydraos config ${config.file}`);
  const presets = config.chain
    .filter((layer) => layer.spec !== config.file)
    .map((layer) => `${layer.spec}${layer.version === undefined ? '' : `@${layer.version}`} (${layer.file})`);
  if (presets.length > 0) log.log?.(`hydraos config presets: ${presets.join(', ')}`);
}

const registry = loadPluginsConfig();

export default registry.entries;
export const frontendKinds = registry.frontendKinds;
export const enabledFrontendPlugins = registry.enabledFrontendPlugins;
export const pluginStatus = registry.status;
export const pluginManagement: PluginManagement = registry.status.management;
export const databaseLayerRevision: number | undefined = registry.status.databaseRevision;
export const layerSnapshotRead: boolean = registry.snapshotRead === true;
export const contractBindings: ContractBindingTable = registry.contracts;
export const pluginCapabilities: ReadonlyMap<string, PluginCapabilities> = registry.capabilities;
export const capabilityGrants: CapabilityGrantTable = registry.grants;

// undefined for an id that no discovered package has
export function pluginSettings(pluginId: string): PluginSettingsDocument | undefined {
  const input = registry.settingsInputs.get(pluginId);
  return input === undefined ? undefined : buildSettingsDocument(input.pkg, input.entry, input.env, input.enabled);
}

// boot calls these; an import-time throw would stop the scripts that load the registry
export function assertContractBindings(table: ContractBindingTable = contractBindings): void {
  try {
    assertBindingTable(table, logger);
  } catch (error) {
    throw annotateWhenLayerCaused(error, (without) => assertBindingTable(without.contracts, SILENT));
  }
}

export function assertCapabilityGrants(table: CapabilityGrantTable = capabilityGrants): void {
  try {
    assertGrantTable(table, logger);
  } catch (error) {
    throw annotateWhenLayerCaused(error, (without) => assertGrantTable(without.grants, SILENT));
  }
}

function annotateWhenLayerCaused(error: unknown, assertWithout: (without: AssembledRegistry) => void): unknown {
  const revision = registry.status.databaseRevision;
  if (revision === undefined) return error;
  try {
    assertWithout(loadPluginsConfig(ownRequire, { omitDatabaseLayer: true, logger: SILENT }));
  } catch {
    return error;
  }
  return annotateDatabaseLayerError(error, revision);
}

export { checkPluginsConfig, type PluginCheckResult } from './check.js';
export { diffLayerDocuments, LAYER_CHANGE_AREAS, type LayerChange } from './layer-diff.js';
export {
  OVERLAY_KINDS,
  overlayKey,
  overlayVariable,
  readOverlay,
  type OverlayKind,
  type OverlayValue,
} from './overlay.js';
