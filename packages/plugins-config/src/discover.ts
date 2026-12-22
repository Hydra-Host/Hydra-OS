import { type HydraosPackageMeta, type PluginManifest, readHydraosPackageMeta } from '@hydrahost/plugin-sdk';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import semver from 'semver';
import { z } from 'zod';

import type { OperatorRoot } from './operator-root.js';

export interface PluginLoadLogger {
  warn(message: string): void;
  log?(message: string): void;
}

export interface DiscoveredPackage {
  name: string;
  meta: HydraosPackageMeta;
  // from the package's own package.json, so a package without a backend manifest still has one
  version: string;
  installedIn: InstalledIn;
  usesRecords: boolean;
  manifest: PluginManifest<z.ZodTypeAny | undefined> | undefined;
  // a statically disabled package that failed to load; its manifest holds only the id and version
  stub?: true;
}

const dependencyMap = z.record(z.string()).default({});
const candidateListsSchema = z.object({ dependencies: dependencyMap, optionalDependencies: dependencyMap });

export function dependencyNames(packageJson: unknown): string[] {
  const lists = candidateListsSchema.parse(packageJson);
  return [...Object.keys(lists.dependencies), ...Object.keys(lists.optionalDependencies)];
}

export type InstalledIn = 'plugins-config' | 'operator-root';

export interface PackageKey {
  name: string;
  meta: HydraosPackageMeta;
  packageJson: string;
  installedIn: InstalledIn;
  usesRecords: boolean;
}

export interface CandidateOptions {
  requireFn: NodeJS.Require;
  dependencyNames: readonly string[];
  // config entries; sources.package labels the layer that lists each one
  listedPackages: readonly { package: string; sources: { package: string } }[];
  // listed only by the database layer, with enabled false: a missing package is skipped, not fatal
  disabledInDatabase?: ReadonlySet<string>;
  logger: PluginLoadLogger;
  root?: OperatorRoot;
  // where a listed package that is not installed belongs, named even before the root exists
  rootDir?: string;
}

const SDK_PACKAGE = '@hydrahost/plugin-sdk';
const SDK_DOCS = 'https://brokkr.hydrahost.com/extend/installing-plugins#sdk-versions';
const packageVersionSchema = z.object({ version: z.string() });
// resolved from plugins-config itself, so the hub, the generator and the tests check against the hub's SDK.
export const HUB_SDK_VERSION = packageVersionSchema.parse(
  createRequire(import.meta.url)(`${SDK_PACKAGE}/package.json`),
).version;
const sdkPeerSchema = z.object({ peerDependencies: z.record(z.string()).optional().catch(undefined) });
const hydraosKeySchema = z.object({ hydraos: z.unknown() });

export const RECORDS_PACKAGE = '@repo/active-record';
const dependencyList = z.record(z.unknown()).optional().catch(undefined);
// a listed name counts whatever its value; a dev dependency is absent from a production install, so it does not
const productionDependenciesSchema = z.object({
  dependencies: dependencyList,
  peerDependencies: dependencyList,
  optionalDependencies: dependencyList,
});

export function readPackageKeys(options: CandidateOptions): PackageKey[] {
  const { logger, root } = options;
  const listedBy = new Map(options.listedPackages.map((entry) => [entry.package, entry.sources.package]));
  const rootNames = root === undefined ? [] : dependencyNames(root.packageJson);
  assertInstalledOnce(options.dependencyNames, rootNames, root);
  const inRoot = new Set(rootNames);
  const keys: PackageKey[] = [];
  for (const name of new Set([...options.dependencyNames, ...rootNames, ...listedBy.keys()])) {
    const layer = listedBy.get(name);
    const installedIn: InstalledIn = inRoot.has(name) ? 'operator-root' : 'plugins-config';
    const packageJson = findPackageJson(requireFor(options, installedIn), name);
    if (packageJson === undefined) {
      if (layer !== undefined && options.disabledInDatabase?.has(name) === true) {
        logger.warn(
          `${name} is listed in the database layer with enabled false but is not installed; the entry is skipped`,
        );
        continue;
      }
      if (layer !== undefined) throw new Error(notInstalled(name, layer, options.rootDir));
      logger.log?.(`plugin ${name} not installed — skipped`);
      continue;
    }
    const pkg = readJson(packageJson, name);
    // an older hub rejects a key field from a later SDK, so the range check names the cause before the schema does
    if (hasHydraosKey(pkg)) assertSdkRange(name, pkg);
    const meta = readHydraosPackageMeta(pkg, name);
    if (meta === undefined) {
      if (layer !== undefined) throw new Error(`${name} is listed in ${layer} but has no hydraos key`);
      continue;
    }
    keys.push({ name, meta, packageJson, installedIn, usesRecords: listsRecords(pkg) });
  }
  return keys;
}

export interface DiscoverOptions extends CandidateOptions {
  // absent in strict mode and in the build, so every load failure throws
  staticallyDisabled?: (key: PackageKey) => boolean;
}

export function discoverPackages(options: DiscoverOptions): DiscoveredPackage[] {
  return readPackageKeys(options).map((key) => ({
    name: key.name,
    meta: key.meta,
    version: packageVersion(key) ?? '',
    installedIn: key.installedIn,
    usesRecords: key.usesRecords,
    ...(key.meta.backend === undefined ? { manifest: undefined } : manifestOrStub(options, key, key.meta.backend)),
  }));
}

function manifestOrStub(
  options: DiscoverOptions,
  key: PackageKey,
  backend: string,
): Pick<DiscoveredPackage, 'manifest' | 'stub'> {
  try {
    return { manifest: loadManifest(requireFor(options, key.installedIn), key.name, key.meta.id, backend) };
  } catch (err) {
    const version = options.staticallyDisabled?.(key) === true ? packageVersion(key) : undefined;
    if (version === undefined) throw err;
    options.logger.warn(`${firstLine(err)}; the plugin is disabled, so boot continues without it`);
    return { manifest: { id: key.meta.id, version }, stub: true };
  }
}

export function requireFor(options: CandidateOptions, installedIn: InstalledIn): NodeJS.Require {
  return installedIn === 'operator-root' && options.root !== undefined ? options.root.requireFn : options.requireFn;
}

function assertInstalledOnce(
  inTree: readonly string[],
  inRoot: readonly string[],
  root: OperatorRoot | undefined,
): void {
  const twice = inRoot.filter((name) => inTree.includes(name));
  if (root === undefined || twice.length === 0) return;
  throw new Error(
    `${twice.join(', ')} installed in both @hydrahost/plugins-config and the operator root ${root.dir}; keep one`,
  );
}

function notInstalled(name: string, layer: string, rootDir: string | undefined): string {
  const install =
    rootDir === undefined
      ? 'set HYDRAOS_PLUGIN_ROOT to an operator root and install it there'
      : `install a community plugin in the operator root: pnpm --dir ${rootDir} add --save-exact ${name}@<version>`;
  return `${name} is listed in ${layer} but is not installed; ${install}`;
}

function assertSdkRange(name: string, pkg: unknown): void {
  const range = sdkPeerSchema.parse(pkg).peerDependencies?.[SDK_PACKAGE];
  if (range === undefined) return;
  const hub = `this hub has ${SDK_PACKAGE} ${HUB_SDK_VERSION}; see ${SDK_DOCS}`;
  if (semver.validRange(range) === null) {
    throw new Error(`${name} declares ${SDK_PACKAGE} ${range}, which is not a semver range; ${hub}`);
  }
  // the hub is the host under test, so a prerelease hub SDK passes a range its release line meets.
  if (!semver.satisfies(HUB_SDK_VERSION, range, { includePrerelease: true })) {
    throw new Error(`${name} needs ${SDK_PACKAGE} ${range}, but ${hub}`);
  }
}

function listsRecords(pkg: unknown): boolean {
  const lists = productionDependenciesSchema.parse(pkg);
  return [lists.dependencies, lists.peerDependencies, lists.optionalDependencies].some(
    (names) => names !== undefined && Object.hasOwn(names, RECORDS_PACKAGE),
  );
}

function hasHydraosKey(pkg: unknown): boolean {
  const parsed = hydraosKeySchema.safeParse(pkg);
  return parsed.success && parsed.data.hydraos !== undefined;
}

function findPackageJson(requireFn: NodeJS.Require, name: string): string | undefined {
  try {
    return requireFn.resolve(`${name}/package.json`);
  } catch (err) {
    const code = errorCode(err);
    if (code !== undefined && MODULE_ABSENT_CODES.has(code)) return undefined;
    if (code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw err;
  }
  return packageJsonAbove(requireFn.resolve(name), name);
}

function packageJsonAbove(entry: string, name: string): string {
  let dir = dirname(entry);
  for (;;) {
    const candidate = join(dir, 'package.json');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`${name}: no package.json above ${entry}`);
    dir = parent;
  }
}

function loadManifest(
  requireFn: NodeJS.Require,
  name: string,
  id: string,
  backend: string,
): PluginManifest<z.ZodTypeAny | undefined> {
  const specifier = `${name}${backend.slice(1)}`;
  let manifest: unknown;
  // reading the default export runs plugin code too (a getter or a proxy), so it throws under the same prefix
  try {
    const loaded: unknown = requireFn(specifier);
    manifest = typeof loaded === 'object' && loaded !== null && 'default' in loaded ? loaded.default : loaded;
  } catch (err) {
    throw new Error(`Failed to load plugin ${name}: ${firstLine(err)}`);
  }
  if (!isPluginManifest(manifest)) {
    throw new Error(`Failed to load plugin ${name}: the default export of ${specifier} is not a plugin manifest`);
  }
  if (manifest.id !== id) throw new Error(`${name}: hydraos id "${id}" does not match manifest id "${manifest.id}"`);
  return manifest;
}

// hydraos-config's packageVersion is out of reach for the reason below, and it walks up from a preset file.
function packageVersion(key: PackageKey): string | undefined {
  const parsed = packageVersionSchema.safeParse(readJson(key.packageJson, key.name));
  return parsed.success ? parsed.data.version : undefined;
}

function readJson(file: string, name: string): unknown {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return value;
  } catch (err) {
    throw new Error(`${name}: cannot read ${file}: ${firstLine(err)}`);
  }
}

// the generator loads this .ts source before tsc, so neither a relative import nor @repo/utils can supply these.
const MODULE_ABSENT_CODES = new Set(['MODULE_NOT_FOUND', 'ERR_MODULE_NOT_FOUND']);

function isPluginManifest(value: unknown): value is PluginManifest<z.ZodTypeAny | undefined> {
  if (typeof value !== 'object' || value === null || !('id' in value) || !('version' in value)) return false;
  return typeof value.id === 'string' && typeof value.version === 'string';
}

function errorCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

function firstLine(err: unknown): string {
  if (err instanceof Error && err.message !== '') return err.message.split('\n')[0] ?? err.message;
  if (typeof err === 'string' && err !== '') return err.split('\n')[0] ?? err;
  return 'Unknown error';
}

export function packageFolder(packageJson: string, name: string, what: string, declared: string): string {
  const dir = join(dirname(packageJson), declared);
  if (statSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error(`${name}: ${what} ${declared} is not a folder`);
  }
  return dir;
}
