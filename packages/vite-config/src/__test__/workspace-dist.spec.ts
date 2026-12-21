// proves which exports of a workspace package resolve to dist in a turbo run, which mocks a dist package no longer
// sees and which packages load twice, on a fixture app with linked packages, and that turbo builds dist first.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  mockThroughConflicts,
  twiceLoadedPackages,
  unreviewedMockPairs,
  workspaceDist,
  workspaceResolution,
} from '../workspace-dist.js';

let root: string;
let appDir: string;
let importMockAppDir: string;

function fixtureRoot(): string {
  return realpathSync(mkdtempSync(path.join(tmpdir(), 'workspace-dist-')));
}

function writePackage(base: string, dir: string, manifest: object, files: Record<string, string> = {}): string {
  const pkgDir = path.join(base, dir);
  mkdirSync(pkgDir, { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(pkgDir, file)), { recursive: true });
    writeFileSync(path.join(pkgDir, file), text);
  }
  writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify(manifest));
  return pkgDir;
}

function fieldsOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value)) : {};
}

function turboTestDependencies(task: string): unknown {
  const lines = readFileSync(path.resolve(__dirname, '../../../../turbo.json'), 'utf8').split('\n');
  const turbo: unknown = JSON.parse(lines.filter((line) => !line.trim().startsWith('//')).join('\n'));
  return fieldsOf(fieldsOf(fieldsOf(turbo).tasks)[task]).dependsOn;
}

function link(from: string, name: string, target: string): void {
  const at = path.join(from, 'node_modules', name);
  mkdirSync(path.dirname(at), { recursive: true });
  symlinkSync(target, at);
}

beforeAll(() => {
  root = fixtureRoot();
  const both = { types: './src/index.ts', require: './dist/index.js', import: './src/index.ts' };
  const twoBuilds = { require: './dist/index.js', import: './dist/index.mjs' };
  const oneBuild = { require: './dist/index.js', import: './dist/index.js' };
  const dual = writePackage(root, 'packages/dual', { name: '@repo/dual', exports: { '.': twoBuilds } });
  const typed = writePackage(root, 'packages/typed', { name: '@repo/typed', exports: { '.': twoBuilds } });
  const same = writePackage(root, 'packages/same', { name: '@repo/same', exports: { '.': oneBuild } });
  const leaf = writePackage(
    root,
    'packages/leaf',
    {
      name: '@repo/leaf',
      dependencies: { '@repo/dual': 'workspace:*', '@repo/typed': 'workspace:*', '@repo/same': 'workspace:*' },
      exports: { '.': both, './*': { require: './dist/*.js', import: './src/*.ts' } },
    },
    {
      'dist/index.js': '',
      'src/index.ts': "import type { Stats } from 'node:fs';\nimport 'node:net';\n",
      'src/builds.ts': "import '@repo/dual';\nimport '@repo/same';\nimport type { T } from '@repo/typed';\n",
    },
  );
  const mid = writePackage(
    root,
    'packages/mid',
    {
      name: '@repo/mid',
      dependencies: { '@repo/leaf': 'workspace:*' },
      optionalDependencies: { '@repo/absent': 'workspace:*' },
      exports: {
        '.': both,
        './testing': { require: './dist/testing.js', import: './src/testing.ts' },
        './esm': { require: './dist/esm.js', import: './dist/esm.mjs' },
      },
    },
    {
      'dist/index.js': '',
      'dist/testing.js': 'require("vitest")',
      'dist/esm.js': '',
      'src/index.ts': "import { spawn } from 'node:child_process';\nexport * from '@repo/leaf';\n",
      'src/__test__/index.spec.ts': "import 'node:http';\n",
    },
  );
  const plugin = writePackage(
    root,
    'packages/plugins/p',
    { name: '@hydrahost/plugin-p', exports: { './contract': { require: './dist/contract.js', import: './src/c.ts' } } },
    { 'dist/contract.js': '' },
  );
  const sourceOnly = writePackage(root, 'packages/src-only', {
    name: '@repo/src-only',
    exports: { '.': { import: './src/index.ts', require: './src/index.ts' } },
  });
  const zod = writePackage(
    root,
    'node_modules/zod',
    { name: 'zod', exports: { '.': { import: './index.js', require: './index.cjs' } } },
    { 'index.cjs': '', 'index.js': '' },
  );
  appDir = writePackage(
    root,
    'apps/app',
    {
      name: 'app',
      dependencies: { '@repo/mid': 'workspace:*', '@hydrahost/plugin-p': 'workspace:*', '@repo/src-only': '*', zod: '3' },
    },
    {
      'src/a.spec.ts': "vi.mock('node:child_process');\nvi.mock('node:fs');\nvi.mock('node:http');\nvi.mock('./local');\n",
      'src/b.test.ts': "vi.doMock('@repo/leaf/sub', () => ({}));\nvi.mock('node:child_process');\n",
      'test/setup/net.ts': "vi.mock('net');\n",
      'src/not-a-spec.ts': "vi.mock('@repo/leaf');\n",
    },
  );
  importMockAppDir = writePackage(
    root,
    'apps/import-mock',
    { name: 'import-mock', dependencies: { '@repo/mid': 'workspace:*' } },
    { 'src/a.spec.ts': "vi.mock(import('node:child_process'), () => ({}));\nvi.doMock(import( \"@repo/leaf\"));\n" },
  );
  link(importMockAppDir, '@repo/mid', mid);
  link(appDir, '@repo/mid', mid);
  link(appDir, '@hydrahost/plugin-p', plugin);
  link(appDir, '@repo/src-only', sourceOnly);
  link(appDir, 'zod', zod);
  link(root, '@repo/leaf', leaf);
  link(root, '@repo/dual', dual);
  link(root, '@repo/typed', typed);
  link(root, '@repo/same', same);
});

const dist = { HYDRAOS_TEST_RESOLVE: 'dist' };
const sources = (env: NodeJS.ProcessEnv, keepSource: string[] = []) =>
  workspaceDist(appDir, { env, keepSource }).alias.map((entry) => entry.find.source);

describe('workspaceResolution', () => {
  it('uses dist in a turbo task and source in a direct run', () => {
    expect(workspaceResolution({ TURBO_HASH: 'abc' })).toBe('dist');
    expect(workspaceResolution({})).toBe('source');
  });

  it('lets HYDRAOS_TEST_RESOLVE override turbo', () => {
    expect(workspaceResolution({ TURBO_HASH: 'abc', HYDRAOS_TEST_RESOLVE: 'source' })).toBe('source');
    expect(workspaceResolution({ HYDRAOS_TEST_RESOLVE: 'dist' })).toBe('dist');
  });
});

describe('workspaceDist', () => {
  it('adds nothing in source mode', () => {
    expect(workspaceDist(appDir, { env: {} })).toEqual({ alias: [], external: [] });
  });

  it('aliases the source exports of direct and hoisted transitive packages, and the single-instance package', () => {
    expect(sources(dist)).toEqual(['^@repo\\/mid$', '^@repo\\/leaf$', '^@repo\\/leaf\\/(.+)$', '^zod$']);
  });

  it('maps a wildcard subpath to the matching dist file', () => {
    const wildcard = workspaceDist(appDir, { env: dist }).alias.find((entry) => entry.find.test('@repo/leaf/a/b'));
    expect('@repo/leaf/a/b'.replace(wildcard?.find ?? '', wildcard?.replacement ?? '')).toBe(
      path.join(root, 'packages/leaf/dist/a/b.js'),
    );
  });

  it('leaves a wildcard subpath on source when only dist still has its file', () => {
    const base = fixtureRoot();
    const lib = writePackage(
      base,
      'packages/lib',
      { name: '@repo/lib', exports: { './*': { require: './dist/*.js', import: './src/*.ts' } } },
      { 'dist/kept.js': '', 'src/kept.ts': '', 'dist/gone.js': '', 'dist/deep/gone.js': '', 'dist/gone.d.ts': '' },
    );
    const app = writePackage(base, 'apps/app', { name: 'app', dependencies: { '@repo/lib': 'workspace:*' } });
    link(app, '@repo/lib', lib);
    const [wildcard] = workspaceDist(app, { env: dist, singleInstance: [] }).alias;
    const aliased = (specifier: string) => wildcard?.find.test(specifier);
    expect(aliased('@repo/lib/kept')).toBe(true);
    expect(aliased('@repo/lib/gone')).toBe(false);
    expect(aliased('@repo/lib/deep/gone')).toBe(false);
    expect(aliased('@repo/lib/gone-later')).toBe(true);
  });

  it('points the single-instance package at its require entry', () => {
    const zod = workspaceDist(appDir, { env: dist }).alias.at(-1);
    expect(zod?.replacement).toBe(path.join(root, 'node_modules/zod/index.cjs'));
  });

  it('externalizes packages/<name>/dist and leaves a plugin in the module graph', () => {
    const { external } = workspaceDist(appDir, { env: dist });
    const matches = (file: string) => external.some((pattern) => pattern.test(path.join(root, file)));
    expect(external).toHaveLength(2);
    expect(matches('packages/mid/dist/index.js')).toBe(true);
    expect(matches('packages/leaf/dist/a/b.js')).toBe(true);
    expect(matches('packages/mid/src/index.ts')).toBe(false);
    expect(matches('packages/plugins/p/dist/contract.js')).toBe(false);
  });

  it('keeps a named package on source, and each package that depends on it', () => {
    expect(sources(dist, ['@repo/mid'])).toEqual(['^@repo\\/leaf$', '^@repo\\/leaf\\/(.+)$', '^zod$']);
    expect(sources(dist, ['@repo/leaf'])).toEqual(['^zod$']);
  });

  it('names the build command when a dist entry is missing', () => {
    const base = fixtureRoot();
    const lib = writePackage(base, 'packages/lib', {
      name: '@repo/lib',
      exports: { '.': { require: './dist/index.js', import: './src/index.ts' } },
    });
    const app = writePackage(base, 'apps/app', { name: 'app', dependencies: { '@repo/lib': 'workspace:*' } });
    link(app, '@repo/lib', lib);
    expect(() => workspaceDist(app, { env: dist, singleInstance: [] })).toThrow(/turbo run build --filter=@repo\/lib/);
  });

  it('fails on a declared package that is not installed', () => {
    const base = fixtureRoot();
    const app = writePackage(base, 'apps/app', { name: 'app', dependencies: { '@repo/gone': 'workspace:*' } });
    expect(() => workspaceDist(app, { env: dist, singleInstance: [] })).toThrow(/@repo\/gone.*is not installed/);
  });
});

describe('twiceLoadedPackages', () => {
  it('names the package with a second build for the import condition that a dist package imports at run time', () => {
    expect(twiceLoadedPackages(appDir)).toEqual(['@repo/dual']);
  });

  it('names nothing when the package that depends on it stays on source', () => {
    expect(twiceLoadedPackages(appDir, { keepSource: ['@repo/leaf'] })).toEqual([]);
  });
});

describe('the test tasks of turbo.json that load dist', () => {
  it.each(['test', 'api#test', 'admin-api#test', 'zctrl#test'])('builds the dependencies before %s', (task) => {
    expect(turboTestDependencies(task)).toContain('^build');
  });
});

describe('mockThroughConflicts', () => {
  it('pairs each dist package with the mocked modules that its source imports at run time', () => {
    expect(mockThroughConflicts(appDir)).toEqual([
      { package: '@repo/leaf', mocked: 'net', specs: ['test/setup/net.ts'] },
      { package: '@repo/mid', mocked: '@repo/leaf', specs: ['src/b.test.ts'] },
      { package: '@repo/mid', mocked: 'child_process', specs: ['src/a.spec.ts', 'src/b.test.ts'] },
    ]);
  });

  it('reads the module of a mock that names it with import()', () => {
    expect(mockThroughConflicts(importMockAppDir)).toEqual([
      { package: '@repo/mid', mocked: '@repo/leaf', specs: ['src/a.spec.ts'] },
      { package: '@repo/mid', mocked: 'child_process', specs: ['src/a.spec.ts'] },
    ]);
  });

  it('reports nothing for a package kept on source', () => {
    expect(mockThroughConflicts(appDir, { keepSource: ['@repo/leaf'] })).toEqual([]);
  });
});

describe('unreviewedMockPairs', () => {
  it('renders each pair as the package and the mocked module', () => {
    expect(unreviewedMockPairs(appDir)).toEqual(['@repo/leaf x net', '@repo/mid x @repo/leaf', '@repo/mid x child_process']);
  });

  it('leaves out the reviewed pairs and the packages kept on source', () => {
    expect(unreviewedMockPairs(appDir, { reviewed: ['@repo/leaf x net', '@repo/mid x @repo/leaf'] })).toEqual([
      '@repo/mid x child_process',
    ]);
    expect(unreviewedMockPairs(appDir, { keepSource: ['@repo/leaf'], reviewed: [] })).toEqual([]);
  });
});
