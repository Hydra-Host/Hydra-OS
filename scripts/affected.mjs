import { execFileSync, spawnSync } from 'node:child_process';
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
export function affectedFilters(files, packages, config, task = 'test') {
  if (!files) return null;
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
    if (global.some((pattern) => posix.matchesGlob(file, pattern))) return null;
    if (['lint', 'typecheck'].includes(task) && !codeChange(file)) continue;
    if (task === 'typecheck' && lintConfig.test(file)) continue;
    const owner = workspaces.find((pkg) => file.startsWith(`${pkg.path}/`));
    if (owner) {
      const local = excludedFromBuild(file, owner, config) || lintConfig.test(file);
      filters.add(`${local ? '' : '...'}${owner.name}`);
    } else if (file.endsWith('/package.json') && /^(apps|packages)\//.test(file)) {
      return null;
    }

    // Match declarations, not files on disk: a deleted input must still select its reader.
    for (const [id, definition] of tasks) {
      const [name, kind] = id.split('#');
      const matches = definition.inputs.some(
        (input) => input.startsWith(rootPrefix) && posix.matchesGlob(file, input.slice(rootPrefix.length)),
      );
      if (!matches) continue;
      if (!kind) return null;
      if (packages.some((pkg) => pkg.name === name)) {
        filters.add(`${['test', 'typecheck', 'lint'].includes(kind) ? '' : '...'}${name}`);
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

function runTurbo(tasks, filters, flags) {
  if (filters?.length === 0) {
    console.error(`No affected packages for ${tasks.join(', ')}.`);
    return;
  }
  if (!filters) console.error('Using the full graph.');
  const result = spawnSync(turbo, ['run', ...tasks, ...(filters ?? []).map((name) => `--filter=${name}`), ...flags], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function main([command, ...args]) {
  const base = process.env.TURBO_SCM_BASE ?? 'origin/master';
  const files = !base || args.includes('--full') ? null : changedFiles(base, args.includes('--committed'));
  const flags = args.filter((arg) => !['--committed', '--with-typecheck', '--full'].includes(arg));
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
        : [command];
  if (!flags.some((flag) => flag.startsWith('--output-logs'))) flags.unshift('--output-logs=new-only');
  const packages = files?.length ? listPackages() : [];
  const config = readConfig();
  const groups = new Map();
  for (const task of tasks) {
    const filters = affectedFilters(files, packages, config, task);
    const key = JSON.stringify(filters);
    if (!groups.has(key)) groups.set(key, { filters, names: [] });
    groups.get(key).names.push(task);
  }
  for (const { filters, names } of groups.values()) runTurbo(names, filters, flags);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
