import { CAPABILITY_ITEM_PATTERN, type CapabilityItem, isCapabilityItem } from '@hydrahost/plugin-sdk';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { z } from 'zod';

import type { PluginLayerDocument } from './layer-document.js';

const JSON_STEM = 'hydraos.config.json';

export const HYDRAOS_CONFIG_STEMS: readonly string[] = [
  'hydraos.config.ts',
  'hydraos.config.mts',
  'hydraos.config.cts',
  'hydraos.config.js',
  'hydraos.config.mjs',
  'hydraos.config.cjs',
  JSON_STEM,
];

export const hydraosPluginEntrySchema = z
  .object({
    package: z.string().refine(isNodePackageSpecifier, {
      message: 'must be a Node package name, not a filesystem path or node:/file: URL',
    }),
    enabled: z.boolean().optional(),
    settings: z.record(z.unknown()).default({}),
  })
  .strict();

const KEBAB_NAME = '[a-z][a-z0-9]*(-[a-z0-9]+)*';
export const CONTRACT_ID = new RegExp(`^${KEBAB_NAME}/${KEBAB_NAME}/v[1-9][0-9]*$`);
export const CONTRACT_KEY = /^[A-Z][A-Z0-9_]*$/;

const contractId = z
  .string()
  .regex(CONTRACT_ID, 'must be a contract id <owner>/<name>/v<major>, such as hydraos/geocoder/v1');
const contractKey = z.string().regex(CONTRACT_KEY, 'must be a key in upper case, such as INFINIBAND');
// not the sdk id schema: it is built on the cjs zod, which z.record here takes for its params under esm
const pluginId = z.string().regex(new RegExp(`^${KEBAB_NAME}$`));
const PREFER_RECORD_MESSAGE =
  'prefer takes { "<contract id>": ["<plugin id>", …] }. The pair form [["a", "b"]] is gone: write one list per contract';
const GRANT_ITEM_MESSAGE = 'a grant item is <kind>:<value>, with kind gate, csp, db, route or csp-staff';
// the regex reaches the emitted JSON schema, which drops refinements; the refine narrows the type to CapabilityItem
const grantItem = z
  .string()
  .regex(CAPABILITY_ITEM_PATTERN, GRANT_ITEM_MESSAGE)
  .refine(isCapabilityItem, { message: GRANT_ITEM_MESSAGE });

export const DATABASE_LAYER_SPEC = 'database';
export const PLUGIN_MANAGEMENT_VALUES = ['off', 'config', 'full'] as const;
export type PluginManagement = (typeof PLUGIN_MANAGEMENT_VALUES)[number];
const managementValue = z.enum(PLUGIN_MANAGEMENT_VALUES);

export const hydraosConfigObject = z.object({
  $schema: z.string().optional(),
  extends: z.array(z.string()).default([]),
  management: managementValue.optional(),
  plugins: z.array(hydraosPluginEntrySchema).default([]),
  bind: z.record(contractId, z.union([pluginId, z.record(contractKey, pluginId)])).default({}),
  prefer: z.record(contractId, z.array(pluginId).min(1), { invalid_type_error: PREFER_RECORD_MESSAGE }).default({}),
  grants: z.record(pluginId, z.array(grantItem)).default({}),
});

export function rejectDuplicatePackages(
  config: Pick<z.output<typeof hydraosConfigObject>, 'plugins'>,
  ctx: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  config.plugins.forEach((entry, index) => {
    if (seen.has(entry.package)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['plugins', index, 'package'],
        message: `package "${entry.package}" is listed twice`,
      });
    }
    seen.add(entry.package);
  });
}

export const hydraosConfigSchema = hydraosConfigObject.strict().superRefine(rejectDuplicatePackages);

const presetPackageSchema = z.object({ version: z.string().optional() });

export type HydraosConfig = z.input<typeof hydraosConfigSchema>;
export type HydraosPluginEntry = z.input<typeof hydraosPluginEntrySchema>;

export interface HydraosConfigEntry {
  package: string;
  enabled?: boolean;
  settings: Record<string, unknown>;
  // label of the layer that listed the package, set enabled and set each top-level settings key:
  // preset spec, operator file or overlay variable
  sources: { package: string; enabled?: string; settings: Record<string, string> };
}

export interface HydraosConfigLayer {
  spec: string;
  file: string;
  version: string | undefined;
}

export interface BindSetting {
  contract: string;
  // one-per-key only
  key?: string;
  plugin: string;
  layer: string;
  // the base preset or a preset that it extends set it, so HYDRAOS_BASE_PRESET= drops it
  basePreset: boolean;
}

export interface PreferSetting {
  contract: string;
  plugins: readonly string[];
  layer: string;
}

export interface GrantSetting {
  pluginId: string;
  item: CapabilityItem;
  // the lowest layer that names the item
  layer: string;
}

export interface LoadedHydraosConfig {
  file: string | undefined;
  // from the static layers and HYDRAOS_PLUGIN_MANAGEMENT only; the database layer cannot set it
  management: PluginManagement;
  plugins: HydraosConfigEntry[];
  bind: BindSetting[];
  preferLists: PreferSetting[];
  grants: GrantSetting[];
  chain: HydraosConfigLayer[];
  // the chain's layers in merge order, lowest first
  layers: HydraosConfigLayer[];
  // packages that only the database layer lists
  databaseOnly: ReadonlySet<string>;
}

type LoadedLayer = Omit<LoadedHydraosConfig, 'file' | 'management' | 'databaseOnly'> & {
  management?: PluginManagement;
};

// a thunk runs only when management is on, so a hub with management off never opens the snapshot
export type DatabaseLayerOption = PluginLayerDocument | (() => PluginLayerDocument | undefined);

export function findConfigFile(cwd: string, env: NodeJS.ProcessEnv): string | undefined {
  const start = resolve(cwd);
  const override = env.HYDRAOS_CONFIG?.trim() ?? '';
  if (override !== '') {
    const file = resolve(start, override);
    if (!existsSync(file)) throw new Error(`HYDRAOS_CONFIG points at ${file}, which does not exist`);
    return file;
  }
  const local = configFileIn(start);
  if (local !== undefined) return local;
  const root = findUp(start, 'pnpm-workspace.yaml');
  return root === undefined || root === start ? undefined : configFileIn(root);
}

export function loadHydraosConfig(
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    requireFn?: NodeJS.Require;
    databaseLayer?: DatabaseLayerOption;
  } = {},
): LoadedHydraosConfig {
  const env = options.env ?? process.env;
  const requireFn = options.requireFn ?? createRequire(import.meta.url);
  const file = findConfigFile(options.cwd ?? process.cwd(), env);
  const base = resolveBasePreset(env, requireFn);
  const baseLayers = base === undefined ? [] : [loadLayerChain(base, requireFn)];
  const staticLayers = [
    ...baseLayers.map((layer) => ({ ...layer, bind: layer.bind.map((entry) => ({ ...entry, basePreset: true })) })),
    ...(file === undefined ? [] : [loadHydraosLayer(file, requireFn)]),
  ];
  const management = managementOf(env, staticLayers);
  const { databaseLayer } = options;
  const document =
    management === 'off' ? undefined : typeof databaseLayer === 'function' ? databaseLayer() : databaseLayer;
  const layers = document === undefined ? staticLayers : [...staticLayers, databaseLayerOf(document)];
  const staticNames = new Set(staticLayers.flatMap((layer) => layer.plugins.map((entry) => entry.package)));
  const databaseOnly = new Set(
    (document?.plugins ?? []).map((entry) => entry.package).filter((name) => !staticNames.has(name)),
  );
  const merged = new Map<string, HydraosConfigEntry>();
  for (const layer of layers) mergeLayer(merged, layer.plugins);
  return {
    file,
    management,
    plugins: [...merged.values()],
    bind: layers.reduce<BindSetting[]>((settings, layer) => mergeBind(settings, layer.bind), []),
    preferLists: layers.reduce<PreferSetting[]>((settings, layer) => mergePreferLists(settings, layer.preferLists), []),
    grants: layers.reduce<GrantSetting[]>((settings, layer) => mergeGrants(settings, layer.grants), []),
    chain: layers.flatMap((layer) => layer.chain),
    layers: layers.flatMap((layer) => layer.layers),
    databaseOnly,
  };
}

function managementOf(env: NodeJS.ProcessEnv, layers: readonly LoadedLayer[]): PluginManagement {
  const raw = env.HYDRAOS_PLUGIN_MANAGEMENT?.trim() ?? '';
  if (raw === '') return layers.reduce<PluginManagement>((value, layer) => layer.management ?? value, 'off');
  const parsed = managementValue.safeParse(raw);
  if (!parsed.success) throw new Error(`HYDRAOS_PLUGIN_MANAGEMENT must be off, config or full, got "${raw}"`);
  return parsed.data;
}

function databaseLayerOf(document: PluginLayerDocument): LoadedLayer {
  const lists = Object.entries(document.prefer).map(([contract, plugins]) => ({
    contract,
    plugins,
    layer: DATABASE_LAYER_SPEC,
  }));
  return {
    plugins: document.plugins.map((entry) => labelEntry(entry, DATABASE_LAYER_SPEC)),
    bind: bindSettings(document.bind, DATABASE_LAYER_SPEC),
    preferLists: lists,
    grants: grantSettings(document.grants, DATABASE_LAYER_SPEC),
    chain: [],
    layers: [{ spec: DATABASE_LAYER_SPEC, file: DATABASE_LAYER_SPEC, version: undefined }],
  };
}

export function loadHydraosLayer(file: string, requireFn: NodeJS.Require): LoadedLayer {
  return loadLayerChain({ spec: file, file, version: undefined }, requireFn);
}

function loadLayerChain(top: HydraosConfigLayer, requireFn: NodeJS.Require): LoadedLayer {
  const chain: HydraosConfigLayer[] = [top];
  const layers: HydraosConfigLayer[] = [];
  return { ...resolveLayer(top, [top.file], chain, layers, requireFn), chain, layers };
}

function resolveBasePreset(env: NodeJS.ProcessEnv, requireFn: NodeJS.Require): HydraosConfigLayer | undefined {
  const spec = env.HYDRAOS_BASE_PRESET?.trim() ?? '';
  if (spec === '') return undefined;
  if (!isNodePackageSpecifier(spec)) throw new Error(`HYDRAOS_BASE_PRESET takes a package name, got ${spec}`);
  return resolvePreset(spec, 'HYDRAOS_BASE_PRESET', requireFn);
}

export function labelEntry(
  entry: z.output<typeof hydraosPluginEntrySchema>,
  label: string,
  settingsLabel: string = label,
): HydraosConfigEntry {
  return {
    package: entry.package,
    ...(entry.enabled === undefined ? {} : { enabled: entry.enabled }),
    settings: entry.settings,
    sources: {
      package: label,
      ...(entry.enabled === undefined ? {} : { enabled: label }),
      settings: Object.fromEntries(Object.keys(entry.settings).map((key) => [key, settingsLabel])),
    },
  };
}

export function mergeSettings(base: Record<string, unknown>, top: Record<string, unknown>): Record<string, unknown> {
  const merged = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(top)) {
    const current = merged.get(key);
    merged.set(key, isPlainRecord(current) && isPlainRecord(value) ? mergeSettings(current, value) : value);
  }
  return Object.fromEntries(merged);
}

export function isNodePackageSpecifier(specifier: string): boolean {
  if (specifier.length === 0 || specifier !== specifier.trim() || /\s/.test(specifier)) return false;
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('\\')) return false;
  if (specifier.includes('\\') || specifier.includes(':')) return false;
  return !specifier.split('/').includes('..');
}

export function formatZodIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `  • ${formatZodIssue(issue)}`).join('\n');
}

function formatZodIssue(issue: z.ZodIssue): string {
  return `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`;
}

function configFileIn(dir: string): string | undefined {
  const found = HYDRAOS_CONFIG_STEMS.filter((stem) => existsSync(join(dir, stem)));
  if (found.length > 1) {
    throw new Error(`${found.length} hydraos config files in ${dir}: ${found.join(', ')}; keep one`);
  }
  return found[0] === undefined ? undefined : join(dir, found[0]);
}

export function findUp(start: string, name: string): string | undefined {
  let dir = start;
  while (!existsSync(join(dir, name))) {
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return dir;
}

function resolveLayer(
  current: HydraosConfigLayer,
  stack: readonly string[],
  chain: HydraosConfigLayer[],
  layers: HydraosConfigLayer[],
  requireFn: NodeJS.Require,
): Pick<LoadedLayer, 'plugins' | 'bind' | 'preferLists' | 'grants' | 'management'> {
  const layer = readLayer(current.file, requireFn);
  const merged = new Map<string, HydraosConfigEntry>();
  let management: PluginManagement | undefined;
  let bind: BindSetting[] = [];
  let preferLists: PreferSetting[] = [];
  let grants: GrantSetting[] = [];
  for (const spec of layer.extends) {
    const preset = resolvePreset(spec, current.file, requireFn);
    if (stack.includes(preset.file)) {
      const cycle = [...stack.slice(stack.indexOf(preset.file)), preset.file];
      throw new Error(`extends cycle: ${cycle.join(' -> ')}`);
    }
    chain.push(preset);
    const resolved = resolveLayer(preset, [...stack, preset.file], chain, layers, requireFn);
    mergeLayer(merged, resolved.plugins);
    bind = mergeBind(bind, resolved.bind);
    preferLists = mergePreferLists(preferLists, resolved.preferLists);
    grants = mergeGrants(grants, resolved.grants);
    management = resolved.management ?? management;
  }
  mergeLayer(
    merged,
    layer.plugins.map((entry) => labelEntry(entry, current.spec)),
  );
  layers.push(current);
  const lists = Object.entries(layer.prefer).map(([contract, plugins]) => ({ contract, plugins, layer: current.spec }));
  preferLists = mergePreferLists(preferLists, lists);
  bind = mergeBind(bind, bindSettings(layer.bind, current.spec));
  grants = mergeGrants(grants, grantSettings(layer.grants, current.spec));
  return { plugins: [...merged.values()], bind, preferLists, grants, management: layer.management ?? management };
}

export function mergeLayer(merged: Map<string, HydraosConfigEntry>, entries: readonly HydraosConfigEntry[]): void {
  for (const entry of entries) {
    const base = merged.get(entry.package);
    const setter = entry.enabled === undefined ? base : entry;
    merged.set(entry.package, {
      package: entry.package,
      ...(setter?.enabled === undefined ? {} : { enabled: setter.enabled }),
      settings: mergeSettings(base?.settings ?? {}, entry.settings),
      sources: {
        package: entry.sources.package,
        ...(setter?.sources.enabled === undefined ? {} : { enabled: setter.sources.enabled }),
        settings: { ...base?.sources.settings, ...entry.sources.settings },
      },
    });
  }
}

function bindSettings(bind: z.output<typeof hydraosConfigSchema>['bind'], layer: string): BindSetting[] {
  return Object.entries(bind).flatMap(([contract, value]) =>
    typeof value === 'string'
      ? [{ contract, plugin: value, layer, basePreset: false }]
      : Object.entries(value).map(([key, plugin]) => ({ contract, key, plugin, layer, basePreset: false })),
  );
}

// a plain bind replaces every key of its contract, and a keyed bind replaces the plain bind and its own key.
function mergeBind(lower: readonly BindSetting[], higher: readonly BindSetting[]): BindSetting[] {
  const replaced = (entry: BindSetting): boolean =>
    higher.some(
      (next) =>
        next.contract === entry.contract &&
        (next.key === undefined || entry.key === undefined || next.key === entry.key),
    );
  return [...lower.filter((entry) => !replaced(entry)), ...higher];
}

function mergePreferLists(lower: readonly PreferSetting[], higher: readonly PreferSetting[]): PreferSetting[] {
  return [...lower.filter((entry) => !higher.some((next) => next.contract === entry.contract)), ...higher];
}

function grantSettings(grants: z.output<typeof hydraosConfigSchema>['grants'], layer: string): GrantSetting[] {
  return Object.entries(grants).flatMap(([pluginId, items]) => items.map((item) => ({ pluginId, item, layer })));
}

// a union: no layer removes an item, and the lowest layer that names one keeps its label
export function mergeGrants(lower: readonly GrantSetting[], higher: readonly GrantSetting[]): GrantSetting[] {
  const merged = [...lower];
  for (const entry of higher) {
    if (!merged.some((held) => held.pluginId === entry.pluginId && held.item === entry.item)) merged.push(entry);
  }
  return merged;
}

function resolvePreset(spec: string, from: string, requireFn: NodeJS.Require): HydraosConfigLayer {
  const relative = spec.startsWith('./') || spec.startsWith('../');
  if (!relative && !isNodePackageSpecifier(spec)) {
    throw new Error(`extends takes a package name or a relative path, got ${spec}`);
  }
  const file = relative ? resolve(dirname(from), spec) : resolvePackagePreset(spec, from, requireFn);
  if (/\.[cm]?ts$/.test(file) && file.split(sep).includes('node_modules')) {
    throw new Error(`preset ${spec} resolves to ${file}; presets under node_modules must be JavaScript`);
  }
  return { spec, file, version: relative ? undefined : packageVersion(file) };
}

function resolvePackagePreset(spec: string, from: string, requireFn: NodeJS.Require): string {
  try {
    return requireFn.resolve(spec);
  } catch (err) {
    throw new Error(`preset ${spec} in ${from} does not resolve: ${errorMessage(err)}`);
  }
}

function packageVersion(file: string): string | undefined {
  const dir = findUp(dirname(file), 'package.json');
  if (dir === undefined) return undefined;
  const parsed = presetPackageSchema.safeParse(readJson(join(dir, 'package.json')));
  return parsed.success ? parsed.data.version : undefined;
}

function readLayer(file: string, requireFn: NodeJS.Require): z.output<typeof hydraosConfigSchema> {
  const raw = file.endsWith('.json') ? readJson(file) : requireConfigModule(file, requireFn);
  const parsed = hydraosConfigSchema.safeParse(raw);
  if (!parsed.success) throw new Error(`Invalid hydraos config ${file}:\n${formatZodIssues(parsed.error)}`);
  return parsed.data;
}

function readJson(file: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`Failed to load hydraos config ${file}: ${errorMessage(err)}`);
  }
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch (err) {
    throw new Error(`Invalid hydraos config ${file}: ${errorMessage(err)}`);
  }
}

function requireConfigModule(file: string, requireFn: NodeJS.Require): unknown {
  let loaded: unknown;
  try {
    loaded = requireFn(file);
  } catch (err) {
    throw new Error(explainLoadError(file, err));
  }
  return isPlainRecord(loaded) && 'default' in loaded ? loaded.default : loaded;
}

function explainLoadError(file: string, err: unknown): string {
  const message = errorMessage(err);
  const firstLine = message.split('\n')[0];
  const code = errorCode(err);
  if (code === 'ERR_UNKNOWN_FILE_EXTENSION') {
    return `${file}: this Node cannot load a ${extname(file)} config; use Node 24.13.1 or newer, or a .js or .json file`;
  }
  if (code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX') {
    return `${file}: erasable syntax only: no enum, namespace or parameter properties (${firstLine})`;
  }
  if (code === 'ERR_REQUIRE_ASYNC_MODULE') return `${file}: no top-level await`;
  if ((code === 'MODULE_NOT_FOUND' || code === 'ERR_MODULE_NOT_FOUND') && namesImporter(file, message)) {
    return `${file}: it imports a package the hub cannot resolve from this directory; outside the hub tree, use ${JSON_STEM}`;
  }
  if (err instanceof Error && err.name === 'SyntaxError') {
    return `${file}: ${firstLine}; if the nearest package.json sets "type": "commonjs", rename the file to .mts or .mjs`;
  }
  return `Failed to load hydraos config ${file}: ${message}`;
}

// node names the importer by its real path, which differs from the found path under a symlinked directory.
function namesImporter(file: string, message: string): boolean {
  const paths = existsSync(file) ? [file, realpathSync(file)] : [file];
  return paths.some((path) => message.includes(`imported from ${path}`) || message.includes(`stack:\n- ${path}\n`));
}

// @repo/utils resolves to src .ts under native ESM, so this package cannot import its isRecord.
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

// a relative import of a sibling .js module would not resolve when the generator loads this .ts source.
function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

// getErrorMessage lives in @repo/utils too, out of reach for the same reason as isRecord.
export function errorMessage(err: unknown): string {
  if (err instanceof Error && err.message !== '') return err.message;
  if (typeof err === 'string' && err !== '') return err;
  return 'Unknown error';
}
