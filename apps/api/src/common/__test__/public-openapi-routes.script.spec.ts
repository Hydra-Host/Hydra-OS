// Proves loadControllerModule still loads a controller after Nest's CommonJS emit.
// Setup: transpile the function with module commonjs and require a fixture.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { API, ModuleKind, ScriptTarget } from '@typescript/native/sync';
import { loadControllerModule } from '../public-openapi-routes';

function compiledLoader(dir: string): string {
  const source = readFileSync(path.join(process.cwd(), 'src/common/public-openapi-routes.ts'), 'utf8');
  const start = source.indexOf('export async function loadControllerModule');
  const end = source.indexOf('\n}\n', start);
  const snippet = `import { createRequire } from 'node:module';\nimport { pathToFileURL } from 'node:url';\n${source.slice(start, end + 3)}\n`;
  const emitted = new API().transpileModule(snippet, {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
    fileName: 'load-controller-module.ts',
  }).outputText;
  const file = path.join(dir, 'load-controller-module.js');
  writeFileSync(file, emitted);
  return file;
}

describe('loadControllerModule', () => {
  it('loads a commonjs controller by filesystem path', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'openapi-cjs-'));
    const fixture = path.join(dir, 'sample.controller.js');
    writeFileSync(fixture, 'exports.marker = 1;\n');
    try {
      await expect(loadControllerModule(fixture)).resolves.toMatchObject({ marker: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('loads a commonjs controller after tsc module commonjs', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'openapi-cjs-'));
    const fixture = path.join(dir, 'sample.controller.js');
    writeFileSync(fixture, 'exports.marker = 1;\n');
    const loader = compiledLoader(dir);
    const script = `
      const { loadControllerModule } = require(${JSON.stringify(loader)});
      loadControllerModule(${JSON.stringify(fixture)}).then((loaded) => {
        if (loaded.marker !== 1) process.exit(1);
      }).catch((error) => { console.error(error); process.exit(1); });
    `;
    try {
      const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stderr).toBe('');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
