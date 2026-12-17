import { ESLint } from 'eslint';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { config } from './base.js';
import { nestJsConfig } from './nest.js';

for (const [preset, overrideConfig] of Object.entries({ base: config, nest: nestJsConfig })) {
  test(`${preset} preserves the effective ESLint rule severities for JavaScript and TypeScript`, async () => {
    const eslint = new ESLint({ overrideConfigFile: true, overrideConfig });
    const path = join(import.meta.dirname, `oxlint-${preset}.json`);
    const native = JSON.parse(execFileSync('oxlint', ['-c', path, '--print-config'], { encoding: 'utf8' }));
    for (const ext of ['js', 'ts']) {
      const { rules } = await eslint.calculateConfigForFile(`index.${ext}`);
      const mapped = { ...native.rules, ...(ext === 'ts' && native.overrides[0].rules) };
      for (const [id, [severity]] of Object.entries(rules)) {
        if (!severity || id === 'no-dupe-args' || id === 'no-octal') continue;
        const rule =
          mapped[id.replace('@typescript-eslint/', 'typescript/')] ?? mapped[id.replace('@typescript-eslint/', '')];
        assert.equal(Array.isArray(rule) ? rule[0] : rule, ['allow', 'warn', 'deny'][severity], `${ext}: ${id}`);
      }
    }
  });
}

function lint(t, preset, code) {
  const cwd = mkdtempSync(join(tmpdir(), 'lint-workspace-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  writeFileSync(join(cwd, 'tsconfig.json'), '{"compilerOptions":{"target":"ES2022","noEmit":true,"strict":true}}');
  writeFileSync(join(cwd, 'index.ts'), code);
  const config = join(import.meta.dirname, `oxlint-${preset}.json`);
  const args = ['-c', config, '--format=json', ...(preset === 'base' ? [] : ['--type-aware']), '.'];
  const result = spawnSync('oxlint', args, { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.ok(result.stdout.startsWith('{'), result.stderr || result.stdout);
  return JSON.parse(result.stdout)
    .diagnostics.map(({ code, severity }) => `${severity}: ${code}`)
    .sort();
}

test('base rejects explicit any and unused variables but accepts ignored arguments', (t) => {
  assert.deepEqual(lint(t, 'base', 'export function f(_arg: any) { const unused = 1; }'), [
    'error: eslint(no-unused-vars)',
    'error: typescript(no-explicit-any)',
  ]);
});

for (const preset of ['nest', 'types']) {
  test(`${preset} reports both typed warnings in a consuming workspace`, (t) => {
    const code = 'declare const input: any; declare function save(id: string): Promise<void>; save(input);';
    assert.deepEqual(lint(t, preset, code), [
      'warning: typescript(no-floating-promises)',
      'warning: typescript(no-unsafe-argument)',
    ]);
  });
}
