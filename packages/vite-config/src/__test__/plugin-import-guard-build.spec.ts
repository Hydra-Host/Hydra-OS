// runs a real Vite build over a plugin frontend fixture with the host aliases configured, as apps/web does.
// the alias plugin runs first in Vite, so only the guard's pre-ordered resolveId hook still sees the alias specifier.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { pluginImportGuard } from '../plugin-import-guard.js';

let root: string;

function write(relativePath: string, content: string): string {
  const path = join(root, relativePath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

async function buildEntry(entry: string): Promise<void> {
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [pluginImportGuard()],
    resolve: { alias: { '@': join(root, 'host'), '~': join(root, 'host') } },
    build: { write: false, rolldownOptions: { input: entry } },
  });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'plugin-import-guard-'));
  write('host/lib/api.ts', 'export const api = 1;\n');
  write(
    'plugin/package.json',
    JSON.stringify({ name: 'fixture-plugin', hydraos: { id: 'fixture', frontend: { kind: 'bundled' } } }),
  );
  write('plugin/frontend/local.ts', 'export const local = 1;\n');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('pluginImportGuard in a Vite build', () => {
  it('fails the build on a host alias import in plugin frontend code', async () => {
    const entry = write('plugin/frontend/aliased.ts', "import { api } from '@/lib/api';\nexport { api };\n");

    await expect(buildEntry(entry)).rejects.toThrow('a host alias does not resolve inside a plugin package');
  });

  it('builds plugin frontend code that imports a relative path', async () => {
    const entry = write('plugin/frontend/relative.ts', "import { local } from './local';\nexport { local };\n");

    await expect(buildEntry(entry)).resolves.toBeUndefined();
  });
});
