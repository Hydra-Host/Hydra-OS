import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const PACKAGE_ROOT = join(__dirname, '..', '..');
const SRC = join(PACKAGE_ROOT, 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__test__' ? [] : sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

const DEPENDENCY_FIELDS = ['dependencies', 'peerDependencies', 'optionalDependencies'] as const;

const manifest: Partial<Record<(typeof DEPENDENCY_FIELDS)[number], Record<string, string>>> = JSON.parse(
  readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'),
);

describe('package boundary', () => {
  const sources = sourceFiles(SRC).map((path) => readFileSync(path, 'utf8'));

  it('reads no request context and no async local storage', () => {
    const ambient = /ContextService|AsyncLocalStorage|async_hooks|PLUGIN_REQUEST_CONTEXT|@repo\/active-record/;

    expect(sources.length).toBeGreaterThan(0);
    expect(sources.filter((source) => ambient.test(source))).toEqual([]);
  });

  it('depends on no workspace package', () => {
    const names = DEPENDENCY_FIELDS.flatMap((field) => Object.keys(manifest[field] ?? {}));

    expect(names.filter((name) => name.startsWith('@repo/'))).toEqual([]);
  });

  it('names no plugin or edition', () => {
    const named = /hydra-infra|managed-edition|@hydrahost\//i;

    expect(sources.filter((source) => named.test(source))).toEqual([]);
    expect(named.test(JSON.stringify(manifest))).toBe(false);
  });
});
