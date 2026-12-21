import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import process from 'node:process';

export type WorkspaceResolution = 'dist' | 'source';

interface DistAlias {
  find: RegExp;
  replacement: string;
}

export interface WorkspaceDist {
  alias: DistAlias[];
  external: RegExp[];
}

interface WorkspaceDistOptions {
  keepSource?: readonly string[];
  singleInstance?: readonly string[];
  env?: NodeJS.ProcessEnv;
}

export interface MockThroughConflict {
  package: string;
  mocked: string;
  specs: string[];
}

interface DistEntry {
  specifier: string;
  target: string;
  source: string | undefined;
}

interface DistPackage {
  name: string;
  dir: string;
  entries: DistEntry[];
}

interface ReachedPackage extends DistPackage {
  dependencies: string[];
  twoBuilds: boolean;
}

const WORKSPACE_SCOPE = /^@(repo|hydrahost)\//;
const IMPORTS_VITEST = /require\(["']vitest["']\)/;
const SPEC_FILE = /\.(spec|test)\.tsx?$/;
const MOCK_CALL = /vi\.(?:doMock|mock)\(\s*(?:import\(\s*)?['"]([^'"]+)['"]/g;
const IMPORT_STATEMENT = /^[ \t]*(?:import|export)\b([^'";]*?)['"]([^'"]+)['"]/gm;
const DYNAMIC_IMPORT = /\b(?:import|require)\(\s*['"]([^'"]+)['"]/g;

// turbo sets TURBO_HASH for a task it runs, and its ^build edge has built every dist by then
export function workspaceResolution(env: NodeJS.ProcessEnv = process.env): WorkspaceResolution {
  const forced = env.HYDRAOS_TEST_RESOLVE;
  if (forced === 'dist' || forced === 'source') return forced;
  return env.TURBO_HASH ? 'dist' : 'source';
}

function fieldsOf(value: unknown): Map<string, unknown> {
  return new Map(typeof value === 'object' && value !== null ? Object.entries(value) : []);
}

function readManifest(dir: string): Map<string, unknown> {
  const manifest: unknown = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
  return fieldsOf(manifest);
}

function namesIn(manifest: Map<string, unknown>, field: string): string[] {
  return [...fieldsOf(manifest.get(field)).keys()];
}

function conditionTarget(entry: unknown, condition: 'import' | 'require'): string | undefined {
  const target = fieldsOf(entry).get(condition);
  if (typeof target === 'string') return target;
  const fallback = fieldsOf(target).get('default');
  return typeof fallback === 'string' ? fallback : undefined;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// the node_modules lookup of Node: a hoisted install links a package only at the repo root
function findPackageDir(fromDir: string, name: string): string | undefined {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const link = path.join(dir, 'node_modules', name);
    if (existsSync(link)) return realpathSync(link);
    if (path.dirname(dir) === dir) return undefined;
  }
}

// one file for both conditions is one copy for the app and for a dist package: only a second build is a second copy
function hasTwoBuilds(entry: unknown): boolean {
  const imported = conditionTarget(entry, 'import');
  return imported !== undefined && imported.startsWith('./dist/') && imported !== conditionTarget(entry, 'require');
}

function distEntriesOf(name: string, pkgDir: string, exportsMap: unknown): DistEntry[] {
  const entries: DistEntry[] = [];
  for (const [subpath, entry] of fieldsOf(exportsMap)) {
    if (!subpath.startsWith('.')) continue;
    const required = conditionTarget(entry, 'require');
    if (!required?.startsWith('./dist/')) continue;
    // a package with an ESM build of its own stays on it: its CJS build would load a second copy of each
    // dependency that the app and the ESM libraries share with it
    const imported = conditionTarget(entry, 'import');
    if (imported?.startsWith('./dist/')) continue;
    const specifier = subpath === '.' ? name : `${name}/${subpath.slice(2)}`;
    if (specifier.split('*').length > 2) continue;
    entries.push({
      specifier,
      target: path.join(pkgDir, required),
      source: imported === undefined ? undefined : path.join(pkgDir, imported),
    });
  }
  return entries;
}

// tsc keeps the dist file of a deleted source file: the subpaths of a wildcard export that only dist still has
function staleSubpaths({ target, source }: DistEntry): string[] {
  const [prefix = '', suffix = ''] = target.split('*');
  const dir = prefix.endsWith(path.sep) ? prefix : path.dirname(prefix);
  if (source === undefined || !existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((file) => path.join(dir, file))
    .filter((file) => file.startsWith(prefix) && file.endsWith(suffix))
    .map((file) => file.slice(prefix.length, file.length - suffix.length))
    .filter((subpath) => !existsSync(source.replace('*', subpath)))
    .map((subpath) => subpath.split(path.sep).join('/'))
    .sort();
}

// only packages/<name>: a plugin under packages/plugins stays in the Vitest module graph
function reachedPackages(appDir: string): ReachedPackage[] {
  const root = realpathSync(appDir);
  const reached: ReachedPackage[] = [];
  const seen = new Set<string>();
  const queue = [{ dir: root, dependencies: new Array<string>() }];
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    const { dir, dependencies } = next;
    const manifest = readManifest(dir);
    const optional = namesIn(manifest, 'optionalDependencies');
    const names = [
      ...namesIn(manifest, 'dependencies'),
      ...optional,
      ...(dir === root ? namesIn(manifest, 'devDependencies') : []),
    ];
    for (const name of names) {
      if (!WORKSPACE_SCOPE.test(name)) continue;
      dependencies.push(name);
      if (seen.has(name)) continue;
      seen.add(name);
      const pkgDir = findPackageDir(dir, name);
      if (pkgDir === undefined) {
        if (optional.includes(name)) continue;
        throw new Error(`${name}, a dependency of ${dir}, is not installed`);
      }
      const direct = path.dirname(pkgDir).endsWith(`${path.sep}packages`);
      const exportsMap = direct ? readManifest(pkgDir).get('exports') : undefined;
      const reachedPackage = {
        name,
        dir: pkgDir,
        entries: distEntriesOf(name, pkgDir, exportsMap),
        dependencies: [],
        twoBuilds: [...fieldsOf(exportsMap).values()].some(hasTwoBuilds),
      };
      reached.push(reachedPackage);
      queue.push(reachedPackage);
    }
  }
  return reached;
}

// a package that depends on a kept one stays on source with it, or Node would load the kept one from dist too
function distPackages(appDir: string, keepSource: readonly string[]): ReachedPackage[] {
  const reached = reachedPackages(appDir);
  const kept = new Set<string>(keepSource);
  for (let before = -1; before !== kept.size;) {
    before = kept.size;
    for (const { name, dependencies } of reached) {
      if (dependencies.some((dependency) => kept.has(dependency))) kept.add(name);
    }
  }
  return reached.filter(({ name, entries }) => entries.length > 0 && !kept.has(name));
}

// resolves each workspace package the app reaches the way the built app does: through the require condition, into dist
export function workspaceDist(appDir: string, options: WorkspaceDistOptions = {}): WorkspaceDist {
  const { keepSource = [], singleInstance = ['zod'], env = process.env } = options;
  if (workspaceResolution(env) === 'source') return { alias: [], external: [] };

  const alias: DistAlias[] = [];
  const external: RegExp[] = [];
  for (const { name, dir, entries } of distPackages(appDir, keepSource)) {
    const before = alias.length;
    for (const { specifier, target, source } of entries) {
      if (!specifier.includes('*')) {
        if (!existsSync(target)) {
          throw new Error(
            `${specifier} resolves to ${target}, which is not built: run "pnpm turbo run build --filter=${name}"`,
          );
        }
        // a testing helper that imports vitest must run inside the Vitest module graph
        if (IMPORTS_VITEST.test(readFileSync(target, 'utf8'))) continue;
      }
      // a stale subpath keeps the source resolution, which fails on it as a direct run does
      const stale = specifier.includes('*') ? staleSubpaths({ specifier, target, source }) : [];
      const capture = stale.length > 0 ? `(?!(?:${stale.map(escapeRegExp).join('|')})$)(.+)` : '(.+)';
      alias.push({
        find: new RegExp(`^${escapeRegExp(specifier).replace('\\*', capture)}$`),
        replacement: target.replace('*', '$1'),
      });
    }
    if (alias.length > before) {
      external.push(new RegExp(`${escapeRegExp(dir + path.sep)}dist${escapeRegExp(path.sep)}`));
    }
  }
  // one copy of a package that ships both ESM and CJS: dist requires the CJS one, so the app source must import it too
  const requireFromApp = createRequire(path.join(realpathSync(appDir), 'package.json'));
  for (const name of singleInstance) {
    alias.push({ find: new RegExp(`^${escapeRegExp(name)}$`), replacement: requireFromApp.resolve(name) });
  }
  return { alias, external };
}

export function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !file.split(path.sep).includes('node_modules'))
    .map((file) => path.join(dir, file));
}

export function mockedSpecifiersOf(text: string): string[] {
  return [...text.matchAll(MOCK_CALL)].map(([, specifier = '']) => specifier);
}

// a type-only import or export loads nothing, so it is left out
export function runtimeSpecifiersOf(text: string): string[] {
  const specifiers: string[] = [];
  for (const [, clause = '', specifier = ''] of text.matchAll(IMPORT_STATEMENT)) {
    if (/^\s+type\b/.test(clause)) continue;
    if (clause.trim() !== '' && !/\bfrom\s*$/.test(clause)) continue;
    specifiers.push(specifier);
  }
  for (const [, specifier = ''] of text.matchAll(DYNAMIC_IMPORT)) specifiers.push(specifier);
  return specifiers;
}

function packageNameOf(specifier: string): string | undefined {
  if (/^(\.|src\/|@\/)/.test(specifier)) return undefined;
  if (specifier.startsWith('node:')) return specifier.slice(5).split('/')[0];
  return specifier.split('/', specifier.startsWith('@') ? 2 : 1).join('/');
}

function isName(name: string | undefined): name is string {
  return name !== undefined;
}

function runtimeImportsOf(text: string): Set<string> {
  return new Set(runtimeSpecifiersOf(text).map(packageNameOf).filter(isName));
}

function runtimeImportsOfPackage(dir: string): Set<string> {
  const imported = new Set<string>();
  for (const file of sourceFiles(path.join(dir, 'src'))) {
    if (SPEC_FILE.test(file) || file.split(path.sep).includes('__test__')) continue;
    for (const dependency of runtimeImportsOf(readFileSync(file, 'utf8'))) imported.add(dependency);
  }
  return imported;
}

// the packages that the test process holds twice in dist mode: the app imports the build of the import condition,
// and a dist package requires the other build, the one of the require condition
export function twiceLoadedPackages(appDir: string, options: Pick<WorkspaceDistOptions, 'keepSource'> = {}): string[] {
  const required = new Set<string>();
  for (const { dir } of distPackages(appDir, options.keepSource ?? [])) {
    for (const name of runtimeImportsOfPackage(dir)) required.add(name);
  }
  return reachedPackages(appDir)
    .filter(({ name, twoBuilds }) => twoBuilds && required.has(name))
    .map(({ name }) => name)
    .sort();
}

// a mock does not reach a module that a natively loaded package imports: each pair this returns is a mock that
// such a package no longer sees in dist mode
export function mockThroughConflicts(
  appDir: string,
  options: Pick<WorkspaceDistOptions, 'keepSource'> = {},
): MockThroughConflict[] {
  const root = realpathSync(appDir);
  const mockedBy = new Map<string, Set<string>>();
  for (const file of [...sourceFiles(path.join(root, 'src')), ...sourceFiles(path.join(root, 'test'))]) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (!SPEC_FILE.test(relative) && !relative.startsWith('test/setup/')) continue;
    for (const specifier of mockedSpecifiersOf(readFileSync(file, 'utf8'))) {
      const name = packageNameOf(specifier);
      if (name === undefined) continue;
      mockedBy.set(name, (mockedBy.get(name) ?? new Set()).add(relative));
    }
  }

  const conflicts: MockThroughConflict[] = [];
  for (const { name, dir } of distPackages(root, options.keepSource ?? [])) {
    for (const mocked of runtimeImportsOfPackage(dir)) {
      const specs = mockedBy.get(mocked);
      if (specs !== undefined && mocked !== name) conflicts.push({ package: name, mocked, specs: [...specs].sort() });
    }
  }
  return conflicts.sort((a, b) => a.package.localeCompare(b.package) || a.mocked.localeCompare(b.mocked));
}

// the pairs of mockThroughConflicts, as "<package> x <mocked module>", that the guard spec of an app has not reviewed
export function unreviewedMockPairs(
  appDir: string,
  options: Pick<WorkspaceDistOptions, 'keepSource'> & { reviewed?: readonly string[] } = {},
): string[] {
  const { keepSource = [], reviewed = [] } = options;
  return mockThroughConflicts(appDir, { keepSource })
    .map((conflict) => `${conflict.package} x ${conflict.mocked}`)
    .filter((pair) => !reviewed.includes(pair));
}
