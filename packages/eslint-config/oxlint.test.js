import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

const TSCONFIG = '{"compilerOptions":{"target":"ES2022","noEmit":true,"strict":true,"jsx":"preserve"}}';

function lint(t, preset, code, file = 'index.ts', config = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'lint-workspace-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, dirname(file)), { recursive: true });
  writeFileSync(join(cwd, 'tsconfig.json'), TSCONFIG);
  writeFileSync(join(cwd, file), code);
  writeFileSync(
    join(cwd, '.oxlintrc.json'),
    JSON.stringify({ extends: [join(import.meta.dirname, `oxlint-${preset}.json`)], ...config }),
  );
  const typed = preset === 'nest' || preset === 'types';
  const args = ['--format=json', ...(typed ? ['--type-aware'] : []), '.'];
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

test('react reports hook and accessibility mistakes', (t) => {
  const code = `import { useEffect, useState } from 'react';
export function Widget({ id }: { id: string }) {
  const [name, setName] = useState('');
  useEffect(() => setName(id), []);
  if (id) useState(0);
  return <img src={name} />;
}
`;
  const found = lint(t, 'react', code, 'widget.tsx');
  assert.ok(found.includes('error: react-hooks(rules-of-hooks)'), found.join());
  assert.ok(found.includes('warning: react-hooks(exhaustive-deps)'), found.join());
});

test('browser globals are defined for react and node globals for nest', (t) => {
  assert.deepEqual(lint(t, 'react', 'window.alert(document.title);\n', 'index.js'), []);
  assert.deepEqual(lint(t, 'nest', 'module.exports = process.env.HOME;\n', 'index.js'), []);
});

test('an undefined name is an error in JavaScript', (t) => {
  assert.deepEqual(lint(t, 'base', 'missing();\n', 'index.js'), ['error: eslint(no-undef)']);
});

const RESTRICTED = 'error: hydraos(no-restricted-syntax)';
const configFile = (workspace) => join(import.meta.dirname, '../../apps', workspace, '.oxlintrc.json');
const restrictedSyntaxOf = (workspace) => {
  const config = JSON.parse(readFileSync(configFile(workspace), 'utf8'));
  const name = 'hydraos/no-restricted-syntax';
  const rule = [config, ...(config.overrides ?? [])].map(({ rules }) => rules?.[name]).find(Boolean);
  return { rules: { [name]: rule } };
};

for (const { workspace, preset, file, rejected, accepted } of [
  {
    workspace: 'admin-web',
    preset: 'react',
    file: 'sleep.spec.ts',
    rejected: [
      'export const wait = () => new Promise((resolve) => setTimeout(resolve, 5));',
      'export const wait = () => new Promise((resolve) => globalThis.setTimeout(resolve, 5));',
    ],
    accepted: ['export const later = (run: () => void) => setTimeout(run, 5);'],
  },
  {
    workspace: 'local-lab-web',
    preset: 'react',
    file: 'button.tsx',
    rejected: ['export const Close = () => <button type="button">✕</button>;'],
    accepted: ['export const Close = () => <button type="button">Close</button>;'],
  },
  {
    workspace: 'api',
    preset: 'nest',
    file: 'index.ts',
    rejected: [
      "import { HttpModule } from '@nestjs/axios';\nexport const used = HttpModule;",
      "export { ApiProperty } from '@nestjs/swagger/dist/decorators';",
      "export const load = () => import('@nestjs/throttler');",
    ],
    accepted: ["import { Module } from '@nestjs/common';\nexport const used = Module;"],
  },
]) {
  const skip = !existsSync(configFile(workspace));
  test(`the restricted syntax of ${workspace} is reported`, { skip }, (t) => {
    const config = restrictedSyntaxOf(workspace);
    const reported = (code) => lint(t, preset, code, file, config).filter((found) => found === RESTRICTED);
    for (const code of rejected) assert.deepEqual(reported(code), [RESTRICTED], code);
    for (const code of accepted) assert.deepEqual(reported(code), [], code);
  });
}
