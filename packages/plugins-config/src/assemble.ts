import {
  collectEnvNames,
  collectEnvSources,
  CORE_CONTRACTS,
  type PluginConfigEntry,
  type PluginManifest,
} from '@hydrahost/plugin-sdk';
import { createRequire } from 'node:module';
import type { z } from 'zod';

import { type DiscoveredPackage, HUB_SDK_VERSION, type PackageKey, type PluginLoadLogger } from './discover.js';
import { enableOf } from './enable.js';
import {
  errorMessage,
  type HydraosConfigEntry,
  type LoadedHydraosConfig,
  mergeGrants,
  mergeLayer,
} from './hydraos-config.js';
import {
  assertDistinctOverlayKeys,
  invalidOverlayGrants,
  overlayEntry,
  overlayGrants,
  overlayKey,
  type OverlayValue,
  readOverlay,
  unmatchedOverlayVariables,
} from './overlay.js';
import {
  type ContractBindingTable,
  type ContractDefinitionInput,
  type ContractPlugin,
  resolveContractBindings,
} from './resolve-contracts.js';
import {
  type CapabilityGrantTable,
  type GrantPlugin,
  type PluginCapabilities,
  resolveCapabilityGrants,
} from './resolve-grants.js';
import {
  byPluginId,
  configLayers,
  type PluginStatusReasonFields,
  type PluginStatusReport,
  type PluginStatusRow,
} from './status.js';

export interface EnabledFrontendPlugin {
  id: string;
  version: string;
  operatorOnly: boolean;
}

// what the settings document of one plugin is built from on request; no parsed setting value is kept
export interface PluginSettingsInput {
  pkg: DiscoveredPackage;
  entry: HydraosConfigEntry | undefined;
  enabled: boolean;
  env: Readonly<Record<string, string | undefined>>;
}

export interface AssembledRegistry {
  entries: PluginConfigEntry<PluginManifest<z.ZodTypeAny | undefined>>[];
  settingsInputs: ReadonlyMap<string, PluginSettingsInput>;
  frontendKinds: ReadonlyMap<string, 'bundled'>;
  // the public enabled-plugins route lists these, so a plugin without a frontend never shows its version
  enabledFrontendPlugins: readonly EnabledFrontendPlugin[];
  status: PluginStatusReport;
  // set by the hub loader: whether it read a snapshot file or marker
  snapshotRead?: boolean;
  contracts: ContractBindingTable;
  // grants.capabilities, kept beside entries because PluginConfigEntry is a stable SDK type
  capabilities: ReadonlyMap<string, PluginCapabilities>;
  grants: CapabilityGrantTable;
}

// plugins require zod, and its esm build defines other classes, so instanceof needs the cjs build.
const { ZodEffects, ZodObject }: typeof import('zod') = createRequire(import.meta.url)('zod');

interface SettingsFailure {
  first: string;
  detail: string;
  // undefined when a schema default threw, so no field was checked.
  fields?: readonly string[];
}

export function assemblePluginsConfig(options: {
  packages: readonly DiscoveredPackage[];
  config: LoadedHydraosConfig;
  env: NodeJS.ProcessEnv;
  logger: PluginLoadLogger;
  // a deprecated alias that sets an overlay variable labels it with the alias name
  overlayLabels?: ReadonlyMap<string, string>;
  // tests pass their own core definitions; the hub reads the SDK's
  coreContracts?: readonly ContractDefinitionInput[];
}): AssembledRegistry {
  const { packages, config, env, logger, overlayLabels } = options;
  const ids = packages.map((pkg) => pkg.meta.id);
  assertUniqueIds(packages);
  assertSchemaNames(packages);
  assertDistinctOverlayKeys(ids);
  const overlay = readOverlay(env);
  for (const variable of unmatchedOverlayVariables(overlay, ids)) {
    logger.warn(`${variable} names no installed plugin; ignored`);
  }
  const overlayOf = (pkg: DiscoveredPackage): OverlayValue | undefined => overlay.get(overlayKey(pkg.meta.id));
  const fileEntries = new Map(config.plugins.map((entry) => [entry.package, entry]));
  const merged = new Map(fileEntries);
  const labelOf = (variable: string): string => overlayLabels?.get(variable) ?? variable;
  mergeLayer(
    merged,
    packages.flatMap((pkg) => {
      const override = overlayOf(pkg);
      if (override === undefined || (override.enabled === undefined && override.settings === undefined)) return [];
      return [overlayEntry(pkg.name, pkg.meta.id, override, labelOf)];
    }),
  );
  const installedKeys = new Set(ids.map(overlayKey));
  const overlayLayers = [...overlay]
    .flatMap(([key, value]) => (installedKeys.has(key) ? value.variables.map(labelOf) : []))
    .sort();

  const owned = ownedEnvNames(packages);
  const isSet = (name: string): boolean => (env[name] ?? '') !== '';
  const enabled = new Map<string, boolean>();
  const settingsOf = new Map<string, Record<string, unknown>>();
  const reasons = new Map<string, PluginStatusReasonFields>();
  const unconfigured = new Set<string>();
  for (const pkg of packages) {
    const override = overlayOf(pkg);
    const entry = merged.get(pkg.name);
    if (entry !== undefined) warnIgnoredSettings(pkg, entry, logger);
    const settings = entry?.settings ?? {};
    const resolved = resolveEnabled(pkg, entry?.enabled, settings);
    if (resolved.failure !== undefined) unconfigured.add(pkg.name);
    const given = [fileEntries.get(pkg.name)?.settings, override?.settings];
    const attempted = (owned.get(pkg.name) ?? []).some(isSet) || given.some(hasSettings);
    if (resolved.failure !== undefined && attempted) {
      if (failsClosed(pkg, resolved.failure, isSet, given)) {
        throw new Error(`Plugin "${pkg.meta.id}" config validation failed:${resolved.failure.detail}`);
      }
      logger.warn(`plugin ${pkg.meta.id} is not configured: ${resolved.failure.first}`);
    }
    enabled.set(pkg.name, resolved.enabled);
    settingsOf.set(pkg.name, settings);
    reasons.set(pkg.name, enableReason(pkg, entry, resolved));
  }

  assertSingleReplacer(packages.filter((pkg) => enabled.get(pkg.name) === true));
  const contracts = resolveContractBindings({
    core: options.coreContracts ?? Object.values<ContractDefinitionInput>(CORE_CONTRACTS),
    plugins: packages.map((pkg) =>
      contractPlugin(pkg, enabled.get(pkg.name) === true, offReason(pkg, merged.get(pkg.name), unconfigured)),
    ),
    settings: { bind: config.bind, prefer: config.preferLists, file: config.file },
  });
  const grantPlugins = packages.flatMap((pkg): GrantPlugin[] =>
    pkg.manifest === undefined
      ? []
      : [
          {
            id: pkg.meta.id,
            enabled: enabled.get(pkg.name) === true && pkg.stub !== true,
            manifest: pkg.manifest,
            usesRecords: pkg.usesRecords,
          },
        ],
  );
  const grantSettings = mergeGrants(
    config.grants,
    packages.flatMap((pkg) => {
      const override = overlayOf(pkg);
      return override === undefined ? [] : overlayGrants(pkg.meta.id, override, labelOf);
    }),
  );
  const grants = resolveCapabilityGrants({
    plugins: grantPlugins,
    installedIds: new Set(ids),
    grants: grantSettings,
    file: config.file,
    invalid: invalidOverlayGrants(overlay),
  });

  const entries: AssembledRegistry['entries'] = [];
  const frontendKinds = new Map<string, 'bundled'>();
  const enabledFrontendPlugins: EnabledFrontendPlugin[] = [];
  const plugins: PluginStatusRow[] = [];
  const settingsInputs = new Map<string, PluginSettingsInput>();
  for (const pkg of packages) {
    const reason = reasons.get(pkg.name);
    if (reason !== undefined) {
      const entry = merged.get(pkg.name);
      const row = statusRow(pkg, enabled.get(pkg.name) === true, reason, entry, env);
      plugins.push(row);
      settingsInputs.set(row.id, { pkg, entry, enabled: row.enabled, env });
    }
    if (pkg.manifest === undefined) continue;
    const isEnabled = enabled.get(pkg.name) === true;
    const settings = settingsOf.get(pkg.name) ?? {};
    if (isEnabled) {
      const failure = settingsFailure(pkg.manifest.configSchema, settings);
      if (failure !== undefined) throw new Error(`Plugin "${pkg.meta.id}" config validation failed:${failure.detail}`);
      if (pkg.meta.frontend !== undefined) {
        frontendKinds.set(pkg.meta.id, pkg.meta.frontend.kind);
        enabledFrontendPlugins.push({
          id: pkg.meta.id,
          version: pkg.manifest.version,
          operatorOnly: pkg.manifest.operatorOnly === true,
        });
      }
    }
    entries.push({ plugin: pkg.manifest, enabled: isEnabled, settings });
  }
  return {
    entries,
    settingsInputs,
    frontendKinds,
    enabledFrontendPlugins,
    contracts,
    capabilities: grants.capabilities,
    grants,
    status: {
      sdkVersion: HUB_SDK_VERSION,
      configLayers: configLayers(config, env, overlayLayers),
      plugins: plugins.sort(byPluginId),
      grants: grants.rows,
      management: config.management,
    },
  };
}

function contractPlugin(pkg: DiscoveredPackage, isEnabled: boolean, off: string): ContractPlugin {
  return {
    id: pkg.meta.id,
    packageName: pkg.name,
    enabled: isEnabled,
    off,
    hasBackendModule: pkg.manifest?.backendModule !== undefined,
    hasFrontend: pkg.meta.frontend !== undefined,
    declarations: pkg.stub === true ? undefined : pkg.manifest,
  };
}

// the wording of a bind problem; the highest layer that set enabled names itself, as in sources.enabled
function offReason(
  pkg: DiscoveredPackage,
  entry: HydraosConfigEntry | undefined,
  unconfigured: ReadonlySet<string>,
): string {
  if (entry?.enabled === false && entry.sources.enabled !== undefined) return `${entry.sources.enabled} disables it`;
  if (unconfigured.has(pkg.name)) return 'it is not configured';
  return 'its hydraos key disables it';
}

export function staticallyDisabled(
  config: LoadedHydraosConfig,
  env: NodeJS.ProcessEnv,
): (key: Pick<PackageKey, 'name' | 'meta'>) => boolean {
  const enable = enableOf(config, env);
  return (key) => enable(key) === false;
}

function resolveEnabled(
  pkg: DiscoveredPackage,
  explicit: boolean | undefined,
  settings: Record<string, unknown>,
): { enabled: boolean; failure?: SettingsFailure } {
  if (explicit !== undefined) return { enabled: explicit };
  if (pkg.meta.enable !== 'when-configured') return { enabled: pkg.meta.enable };
  const failure = settingsFailure(pkg.manifest?.configSchema, settings);
  return failure === undefined ? { enabled: true } : { enabled: false, failure };
}

function enableReason(
  pkg: DiscoveredPackage,
  entry: HydraosConfigEntry | undefined,
  resolved: { enabled: boolean; failure?: SettingsFailure },
): PluginStatusReasonFields {
  if (pkg.stub === true) return { reason: 'load-failed' };
  if (pkg.meta.backend === undefined) return { reason: 'no-hub-backend' };
  const layer = entry?.sources.enabled;
  if (entry?.enabled !== undefined && layer !== undefined) {
    return { reason: entry.enabled ? 'layer-on' : 'layer-off', layer };
  }
  if (pkg.meta.enable === true) return { reason: 'default-on' };
  if (pkg.meta.enable === false) return { reason: 'default-off' };
  if (resolved.failure === undefined) return { reason: 'configured' };
  const fields = (resolved.failure.fields ?? []).filter((field) => field !== '');
  return { reason: 'not-configured', missingSettings: [...new Set(fields)] };
}

function statusRow(
  pkg: DiscoveredPackage,
  isEnabled: boolean,
  reason: PluginStatusReasonFields,
  entry: HydraosConfigEntry | undefined,
  env: Readonly<Record<string, string | undefined>>,
): PluginStatusRow {
  return {
    id: pkg.meta.id,
    package: pkg.name,
    version: pkg.version,
    installedIn: pkg.installedIn === 'operator-root' ? 'operator-root' : 'hub',
    enabled: isEnabled && pkg.manifest !== undefined && pkg.stub !== true,
    ...reason,
    settingSources: settingSources(pkg, entry, env),
    ignoredSettings: entry === undefined ? [] : ignoredSettingKeys(pkg, entry),
    spokeParts: {
      zoneController: pkg.meta.bridge !== undefined || pkg.manifest?.bridgeModule !== undefined,
      agent: pkg.meta.agent !== undefined,
    },
  };
}

// a source names the layer or the variable that supplied a key, never its value
export function settingSources(
  pkg: DiscoveredPackage,
  entry: HydraosConfigEntry | undefined,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const sources: Record<string, string> = { ...entry?.sources.settings };
  const schema = pkg.manifest?.configSchema;
  const root = schema === undefined ? undefined : rootObject(schema);
  for (const [key, field] of Object.entries<z.ZodTypeAny>(root?.shape ?? {})) {
    const name = collectEnvSources(field, env)[0];
    if (sources[key] === undefined && name !== undefined) sources[key] = `env:${name}`;
  }
  return sources;
}

function settingsFailure(
  schema: z.ZodTypeAny | undefined,
  settings: Record<string, unknown>,
): SettingsFailure | undefined {
  if (schema === undefined) return undefined;
  try {
    const parsed = schema.safeParse(settings);
    if (parsed.success) return undefined;
    // a zod message can quote the received value, which can be a secret, so only key paths print
    const paths = parsed.error.issues.map((issue) => (issue.path.length > 0 ? issue.path.join('.') : '(root)'));
    return {
      first: paths[0] ?? '(root)',
      detail: `\n${paths.map((path) => `  • ${path}`).join('\n')}`,
      fields: parsed.error.issues.map((issue) => (issue.path.length > 0 ? String(issue.path[0]) : '')),
    };
  } catch (err) {
    // zod runs a schema default inside safeParse and does not catch what the default throws.
    const line = errorMessage(err).split('\n')[0];
    return { first: line, detail: ` ${line}` };
  }
}

// a disabled plugin registers no gate handler, and the gate bus lets a gate with no handler pass.
function failsClosed(
  pkg: DiscoveredPackage,
  failure: SettingsFailure,
  isSet: (name: string) => boolean,
  given: readonly (Record<string, unknown> | undefined)[],
): boolean {
  const schema = pkg.manifest?.configSchema;
  if (schema === undefined || (pkg.manifest?.allowedGates ?? []).length === 0) return false;
  if (failure.fields === undefined) return true;
  const fields = topLevelEnvNames(schema);
  return failure.fields.every((field) =>
    fields === undefined
      ? collectEnvNames(schema).some(isSet) || given.some(hasSettings)
      : (fields.get(field) ?? []).some(isSet) || given.some((settings) => settings?.[field] !== undefined),
  );
}

export function topLevelEnvNames(schema: z.ZodTypeAny): Map<string, string[]> | undefined {
  const root = rootObject(schema);
  if (root === undefined) return undefined;
  return new Map(Object.entries(root.shape).map(([key, field]) => [key, collectEnvNames(field)]));
}

export function rootObject(schema: z.ZodTypeAny): z.ZodObject<z.ZodRawShape> | undefined {
  let node = schema;
  while (node instanceof ZodEffects) node = node.innerType();
  return isZodObject(node) ? node : undefined;
}

function isZodObject(node: z.ZodTypeAny): node is z.ZodObject<z.ZodRawShape> {
  return node instanceof ZodObject;
}

// a warning names the layer of each setting and never its value, which can be a secret.
function warnIgnoredSettings(pkg: DiscoveredPackage, entry: HydraosConfigEntry, logger: PluginLoadLogger): void {
  const ignored = ignoredSettingKeys(pkg, entry);
  if (ignored.length === 0) return;
  if (pkg.manifest?.configSchema === undefined) {
    const layers = [...new Set(ignored.map((key) => entry.sources.settings[key]))].join(', ');
    logger.warn(`plugin ${pkg.meta.id} has no settings schema and ignores settings from ${layers}`);
    return;
  }
  for (const key of ignored) {
    logger.warn(`plugin ${pkg.meta.id} ignores unknown setting ${key} from ${entry.sources.settings[key]}`);
  }
}

export function ignoredSettingKeys(pkg: DiscoveredPackage, entry: HydraosConfigEntry): string[] {
  const keys = Object.keys(entry.settings);
  if (pkg.manifest === undefined || pkg.stub === true) return [];
  const schema = pkg.manifest.configSchema;
  if (schema === undefined) return keys;
  const shape = rootObject(schema)?.shape;
  return shape === undefined ? [] : keys.filter((key) => !Object.hasOwn(shape, key));
}

function assertUniqueIds(packages: readonly DiscoveredPackage[]): void {
  const owners = new Map<string, string>();
  for (const pkg of packages) {
    const owner = owners.get(pkg.meta.id);
    if (owner !== undefined) throw new Error(`plugin id "${pkg.meta.id}" is declared by both ${owner} and ${pkg.name}`);
    owners.set(pkg.meta.id, pkg.name);
  }
}

// two enabled plugins cannot both own one region, so boot stops and names the fix
function assertSingleReplacer(packages: readonly DiscoveredPackage[]): void {
  const owners = new Map<string, string>();
  for (const pkg of packages) {
    for (const slot of pkg.meta.frontend?.slots?.replaces ?? []) {
      const owner = owners.get(slot);
      if (owner === undefined) {
        owners.set(slot, pkg.meta.id);
        continue;
      }
      throw new Error(
        `plugins "${owner}" and "${pkg.meta.id}" both replace the slot "${slot}"; disable one of them: ` +
          `HYDRAOS_PLUGIN_${overlayKey(owner)}_ENABLED=false or HYDRAOS_PLUGIN_${overlayKey(pkg.meta.id)}_ENABLED=false`,
      );
    }
  }
}

function assertSchemaNames(packages: readonly DiscoveredPackage[]): void {
  for (const pkg of packages) {
    const actual = pkg.manifest?.schemaName;
    const expected = `plugin_${pkg.meta.id.replace(/-/g, '_')}`;
    if (actual !== undefined && actual !== expected) {
      throw new Error(`Plugin "${pkg.meta.id}" declares schemaName "${actual}", but its id requires "${expected}"`);
    }
  }
}

// a variable that several candidate schemas read, such as an admin org id, does not show which plugin was meant.
// a fallback name such as BASE_URL can be a host variable, so only the first name of each default counts.
function ownedEnvNames(packages: readonly DiscoveredPackage[]): Map<string, string[]> {
  const readers = new Map<string, number>();
  for (const pkg of packages) {
    const schema = pkg.manifest?.configSchema;
    if (schema === undefined) continue;
    for (const name of collectEnvNames(schema)) readers.set(name, (readers.get(name) ?? 0) + 1);
  }
  return new Map(
    packages.map((pkg): [string, string[]] => {
      const schema = pkg.manifest?.configSchema;
      const primary = schema === undefined ? [] : collectEnvNames(schema, { primaryOnly: true });
      return [pkg.name, primary.filter((name) => readers.get(name) === 1)];
    }),
  );
}

function hasSettings(settings: Record<string, unknown> | undefined): boolean {
  return settings !== undefined && Object.keys(settings).length > 0;
}
