import { spawnSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { posix, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const fullScan = [
  'devenv.{nix,yaml,lock}',
  'devenv/{treefmt-module.nix,flake.nix,flake.lock}',
  'devenv/pkgs/**',
  '.oxfmtrc.json',
  '.editorconfig',
  '.hadolint.yaml',
  'apps/local-sim/pyproject.toml',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'scripts/format-affected.mjs',
];

export const usesOxfmt = (file) => /\.(?:tsx?|[cm]?js|json|mdx?|s?css|ya?ml)$/.test(file);

// Treefmt owns formatter rules. Reject known non-inputs here to avoid starting pnpm for them.
export function formatFiles(files) {
  if (!files || files.some((file) => fullScan.some((pattern) => posix.matchesGlob(file, pattern)))) return null;
  return [...new Set(files)].filter((file) => {
    if (
      file === '.gitlab-ci.yml' ||
      file.startsWith('.gitlab/ci/') ||
      /(?:^|\/)(?:__tests?__|__fixtures__|node_modules|dist|coverage|test-vectors)\//.test(file)
    )
      return false;
    if (file.endsWith('/routeTree.gen.ts')) return false;
    return (
      usesOxfmt(file) ||
      /\.(?:sh|bash|envrc(?:\..*)?|nix|toml)$/.test(file) ||
      /(?:^|\/)Dockerfile$|\.[Dd]ockerfile$/.test(file) ||
      posix.matchesGlob(file, 'apps/local-sim/**/*.py')
    );
  });
}

export function runFormat(files, flags = []) {
  const paths = formatFiles(files)?.filter((file) =>
    lstatSync(resolve(root, file), { throwIfNoEntry: false })?.isFile(),
  );
  const dry = flags.some((flag) => flag === '--dry' || flag.startsWith('--dry='));
  const batch = 200;
  for (let i = 0; i < (paths?.length ?? 1); i += batch) {
    const args = ['--ci', '--no-cache', ...(paths ? ['--', ...paths.slice(i, i + batch)] : [])];
    if (dry) {
      console.log('treefmt', ...args);
      continue;
    }
    const result = spawnSync('treefmt', args, { cwd: root, stdio: 'inherit' });
    if (result.error) throw result.error;
    if (result.status !== 0) return result.status ?? 1;
  }
  return 0;
}
