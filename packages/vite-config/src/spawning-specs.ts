import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { unitProjectFiles, type UnitProjectFiles } from './vitest.js';
import { mockedSpecifiersOf, runtimeSpecifiersOf, sourceFiles } from './workspace-dist.js';

export interface SpawningSpec {
  spec: string;
  through: string[];
}

const SPEC_FILE = /\.(spec|test)\.ts$/;
const PROCESS_MODULE = /^(?:(?:node:)?child_process|execa)$/;

// the directory part of a glob that holds no pattern, which is where its files can be
function staticBaseOf(glob: string): string {
  const segments = glob.split('/');
  const firstPattern = segments.findIndex((segment) => /[*?[{!(]/.test(segment));
  return segments.slice(0, firstPattern === -1 ? -1 : firstPattern).join('/');
}

function unitProjectSpecs(root: string, unit: UnitProjectFiles): string[] {
  const { include, exclude } = unitProjectFiles(unit);
  const files = new Set<string>();
  for (const base of new Set(include.map(staticBaseOf))) {
    for (const file of sourceFiles(path.join(root, base))) {
      files.add(path.relative(root, file).split(path.sep).join('/'));
    }
  }
  const matchesAny = (file: string, globs: string[]): boolean => globs.some((glob) => path.matchesGlob(file, glob));
  return [...files].filter((file) => matchesAny(file, include) && !matchesAny(file, exclude)).sort();
}

function isTestSupport(relative: string): boolean {
  return (relative.startsWith('test/') || relative.split('/').includes('__test__')) && !SPEC_FILE.test(relative);
}

function resolveInApp(root: string, from: string, specifier: string): string | undefined {
  const base = specifier.startsWith('.')
    ? path.resolve(root, path.dirname(from), specifier)
    : specifier.startsWith('src/')
      ? path.resolve(root, specifier)
      : undefined;
  if (base === undefined) return undefined;
  const found = [base, `${base}.ts`, base.replace(/\.js$/, '.ts'), path.join(base, 'index.ts')].find(
    (candidate) => candidate.endsWith('.ts') && existsSync(candidate),
  );
  return found === undefined ? undefined : path.relative(root, found).split(path.sep).join('/');
}

// lists each spec of the worker-thread project that can start a real process: it, or a test helper that it imports,
// imports a process module that the spec does not mock. A production module that spawns is not followed
export function unitSpecsThatSpawn(
  appDir: string,
  unit: UnitProjectFiles,
  reviewed: readonly string[] = [],
): SpawningSpec[] {
  const root = realpathSync(appDir);
  const texts = new Map<string, string>();
  const textOf = (relative: string): string => {
    const text = texts.get(relative) ?? readFileSync(path.join(root, relative), 'utf8');
    texts.set(relative, text);
    return text;
  };

  const spawning: SpawningSpec[] = [];
  for (const spec of unitProjectSpecs(root, unit)) {
    if (mockedSpecifiersOf(textOf(spec)).some((mocked) => PROCESS_MODULE.test(mocked))) continue;

    const through: string[] = [];
    const seen = new Set([spec]);
    const queue = [spec];
    for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
      const specifiers = runtimeSpecifiersOf(textOf(file));
      if (specifiers.some((specifier) => PROCESS_MODULE.test(specifier)) && !reviewed.includes(file)) {
        through.push(file);
      }
      for (const specifier of specifiers) {
        const target = resolveInApp(root, file, specifier);
        if (target === undefined || seen.has(target) || !isTestSupport(target)) continue;
        seen.add(target);
        queue.push(target);
      }
    }
    if (through.length > 0) spawning.push({ spec, through: through.sort() });
  }
  return spawning;
}
