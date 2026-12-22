import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runFormat } from './format-affected.mjs';

const root = resolve(import.meta.dirname, '..');
const turbo = resolve(root, 'node_modules/.bin/turbo');
const rootPrefix = '$TURBO_ROOT$/';
const workspaceInputs = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  '.pnpmfile.cjs',
  '.npmrc',
  'turbo.json',
  'tsconfig.json',
  'scripts/affected.mjs',
  'scripts/ci/affected.mjs',
  'scripts/ci/lint-guards.mjs',
  'scripts/format-affected.mjs',
];

export function changedFiles(base, committed, cwd = root) {
  const merge = spawnSync('git', ['merge-base', '--', base, 'HEAD'], { cwd, encoding: 'utf8' });
  if (merge.status !== 0) return null;
  const gitPaths = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
  const files = gitPaths(
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    merge.stdout.trim(),
    ...(committed ? ['HEAD'] : []),
    '--',
  );
  if (!committed) files.push(...gitPaths('ls-files', '--others', '--exclude-standard', '-z'));
  return files;
}

const codeInput = /\.(?:[cm]?[jt]sx?|jsonc?|prisma|proto|mdx|graphql|gql|wasm|vue|svelte)$/i;
const lintConfig = /(?:^|\/)(?:eslint\.config\.[cm]?js|\.oxlintrc\.json|oxlint-[^/]+\.json)$/;
const spec = /\.(test-d|test|spec)\.[cm]?[jt]sx?$/;

export function codeChange(file) {
  return (
    workspaceInputs.includes(file) ||
    /^(?:buf(?:\.gen)?\.yaml|proto\/|plugins\/|hydraos\.config\.)/.test(file) ||
    (codeInput.test(file) && /^(apps|packages)\//.test(file)) ||
    lintConfig.test(file)
  );
}

function excludedFromBuild(file, owner, config) {
  const build = config.tasks[`${owner.name}#build`] ?? config.tasks.build;
  return (
    spec.test(file) &&
    build.inputs?.some((input) => {
      if (!input.startsWith('!')) return false;
      const pattern = input.slice(1);
      return pattern.startsWith(rootPrefix)
        ? posix.matchesGlob(file, pattern.slice(rootPrefix.length))
        : posix.matchesGlob(file.slice(owner.path.length + 1), pattern);
    })
  );
}

// null means full graph. An empty filter list must never reach Turbo: it means no work.
// owners: only the packages that own a changed file and the declared readers of a root input.
export function affectedFilters(files, packages, config, task = 'test', owners = false) {
  if (!files) return null;
  const consumers = owners ? '' : '...';
  const filters = new Set();
  const global = [...workspaceInputs, ...(config.globalDependencies ?? [])];
  const workspaces = packages.toSorted((a, b) => b.path.length - a.path.length);
  const kinds = new Set(['gen', 'db:generate', 'build', task]);
  if (task === 'typecheck') kinds.add('test');
  const tasks = Object.entries(config.tasks).filter(
    ([id, definition]) =>
      kinds.has(id.split('#').at(-1)) && definition.inputs?.some((input) => input.startsWith(rootPrefix)),
  );

  for (const file of files) {
    const workspaceWide = global.some((pattern) => posix.matchesGlob(file, pattern));
    if (workspaceWide && !owners) return null;
    if (['lint', 'typecheck'].includes(task) && !codeChange(file)) continue;
    if (task === 'typecheck' && lintConfig.test(file)) continue;
    const owner = workspaces.find((pkg) => file.startsWith(`${pkg.path}/`));
    if (owner) {
      const local = excludedFromBuild(file, owner, config) || lintConfig.test(file);
      filters.add(`${local ? '' : consumers}${owner.name}`);
    } else if (!owners && file.endsWith('/package.json') && /^(apps|packages)\//.test(file)) {
      return null;
    }

    // Match declarations, not files on disk: a deleted input must still select its reader.
    for (const [id, definition] of tasks) {
      const [name, kind] = id.split('#');
      const matches = definition.inputs.some(
        (input) => input.startsWith(rootPrefix) && posix.matchesGlob(file, input.slice(rootPrefix.length)),
      );
      if (!matches) continue;
      if (!kind) {
        // no owner test covers a generic input such as proto/**, so its consumers must run
        if (owners && (owner || workspaceWide)) continue;
        return null;
      }
      if (packages.some((pkg) => pkg.name === name)) {
        filters.add(`${['test', 'typecheck', 'lint'].includes(kind) ? '' : consumers}${name}`);
      }
    }
  }
  return [...filters].filter((name) => !filters.has(`...${name}`)).sort();
}

export function listPackages(filters = null) {
  if (filters?.length === 0) return [];
  const list = execFileSync(turbo, ['ls', '--output=json', ...(filters ?? []).map((name) => `--filter=${name}`)], {
    cwd: root,
    encoding: 'utf8',
  });
  return JSON.parse(list).packages.items;
}

export function readConfig() {
  const ts = createRequire(import.meta.url)('typescript');
  const { config, error } = ts.readConfigFile(resolve(root, 'turbo.json'), ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  return config;
}

function turboRun(args) {
  const result = spawnSync(turbo, ['run', ...args], { cwd: root, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function runTurbo(tasks, filters, flags) {
  if (filters?.length === 0) {
    console.error(`No affected packages for ${tasks.join(', ')}.`);
    return;
  }
  if (!filters) console.error('Using the full graph.');
  turboRun([...tasks, ...(filters ?? []).map((name) => `--filter=${name}`), ...flags]);
}

function expand(filters, packages) {
  if (!filters) return packages.length ? packages : listPackages();
  if (filters.some((name) => name.startsWith('...'))) return listPackages(filters);
  return packages.filter((pkg) => filters.includes(pkg.name));
}

function withScript(selected, task) {
  return selected.filter((pkg) => {
    const { scripts } = JSON.parse(readFileSync(resolve(root, pkg.path, 'package.json'), 'utf8'));
    return Boolean(scripts?.[task]);
  });
}

// One Turbo run for each distinct selection. With --own-tests the two filter lists of a package
// with no dependents differ as text, so compare the selected packages to keep one parallel run.
export function taskGroups(tasks, files, packages, config, ownTests, expandFilters = expand) {
  const groups = new Map();
  for (const task of tasks) {
    const filters = affectedFilters(files, packages, config, task, ownTests && task === 'test');
    const key = ownTests
      ? JSON.stringify(
          expandFilters(filters, packages)
            .map((pkg) => pkg.name)
            .sort(),
        )
      : JSON.stringify(filters);
    if (!groups.has(key)) groups.set(key, { filters, names: [] });
    groups.get(key).names.push(task);
  }
  return [...groups.values()];
}

// Selections that differ still share one Turbo run, and so one task limit: a filter applies to every
// task of a run, so name each task of each selected package.
export function packageTasks(groups, packages, expandFilters = expand, runnable = withScript) {
  return groups.flatMap(({ filters, names }) => {
    const selected = expandFilters(filters, packages);
    return names.flatMap((task) => runnable(selected, task).map((pkg) => `${pkg.name}#${task}`));
  });
}

function main([command, ...args]) {
  const base = process.env.TURBO_SCM_BASE ?? 'origin/master';
  const files = !base || args.includes('--full') ? null : changedFiles(base, args.includes('--committed'));
  const ownTests = args.includes('--own-tests');
  const flags = args.filter((arg) => !['--committed', '--with-typecheck', '--full', '--own-tests'].includes(arg));
  if (command === 'format' || command === 'check') {
    const status = runFormat(files, flags);
    if (status !== 0) process.exit(status);
    if (command === 'format') return;
  }
  const tasks =
    command === 'check'
      ? ['lint', 'typecheck', 'test']
      : args.includes('--with-typecheck')
        ? ['typecheck', 'test']
        : [command === 'plan' ? 'test' : command];
  const packages = files?.length ? listPackages() : [];
  const config = readConfig();
  if (command === 'plan') {
    const counts = tasks.map((task) => {
      const filters = affectedFilters(files, packages, config, task, ownTests && task === 'test');
      return `${task}=${withScript(expand(filters, packages), task).length}`;
    });
    console.log(counts.join(' '));
    return;
  }
  if (!flags.some((flag) => flag.startsWith('--output-logs'))) flags.unshift('--output-logs=new-only');
  const groups = taskGroups(tasks, files, packages, config, ownTests);
  if (ownTests && groups.length > 1) {
    const ids = packageTasks(groups, packages);
    if (ids.length === 0) console.error(`No affected packages for ${tasks.join(', ')}.`);
    else turboRun([...ids, ...flags]);
    return;
  }
  for (const { filters, names } of groups) runTurbo(names, filters, flags);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
