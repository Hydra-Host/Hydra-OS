// Proves the browser-safety guard in packages/utils/.oxlintrc.json: it rejects Node, NestJS and zod
// imports and the Node globals in utils source, allows everything else, and leaves test files alone.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { isRecord } from '../type-guards';

const PACKAGE_ROOT = resolve(__dirname, '../..');
const OXLINT = join(dirname(createRequire(__filename).resolve('oxlint/package.json')), 'bin', 'oxlint');
const GUARD_RULE = /no-restricted-(?:imports|globals)/;

const STATIC_IMPORTS = [
  "import { readFile } from 'node:fs';",
  "import { readFile } from 'fs';",
  "import { readFile } from 'fs/promises';",
  "import { posix } from 'path/posix';",
  "export { readFile } from 'node:fs/promises';",
  "import { Injectable } from '@nestjs/common';",
  "import { z } from 'zod';",
  "import { z } from 'zod/v4';",
  ...builtinModules.filter((name) => !name.startsWith('node:')).map((name) => `import '${name}';`),
];
const DYNAMIC_IMPORTS = [
  "export const loaded = await import('node:fs');",
  "export const loaded = await import('fs');",
  "export const loaded = await import('fs/promises');",
  "export const loaded = await import('@nestjs/common');",
  "export const loaded = await import('zod');",
  "export const loaded = await import('zod/v4');",
];
const NODE_GLOBALS = ["export const size = Buffer.byteLength('x');", 'export const env = process.env.NODE_ENV;'];
const ALLOWED = [
  "import { isIpv4 } from './ipv4';",
  "import proxyAddr from 'proxy-addr';",
  "import { zodiac } from 'zodiac';",
  "import { extra } from 'zod-extra';",
  "import { copy } from 'fs-extra';",
  "import { nest } from '@nestjsx/crud';",
  "export const loaded = await import('./ipv4');",
  'export const processId = 1;',
];
const NODE_CODE = "import { readFile } from 'node:fs';\nimport { z } from 'zod';\nexport const env = process.env;";

const workspace = mkdtempSync(join(tmpdir(), 'utils-lint-'));
const sources = [...STATIC_IMPORTS, ...DYNAMIC_IMPORTS, ...NODE_GLOBALS, ...ALLOWED];
const violations = new Map<string, string[]>();

function fileOf(code: string): string {
  return `src/probe-${sources.indexOf(code)}.ts`;
}

function parseRecord(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!isRecord(value)) throw new Error(`not an object: ${text.slice(0, 200)}`);
  return value;
}

function listOf(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('not a list');
  return value;
}

describe('utils browser-safety lint guard', () => {
  beforeAll(() => {
    const config = parseRecord(readFileSync(join(PACKAGE_ROOT, '.oxlintrc.json'), 'utf8'));
    const presets = listOf(config.extends).map((file) => resolve(PACKAGE_ROOT, String(file)));
    mkdirSync(join(workspace, 'src/__test__'), { recursive: true });
    writeFileSync(join(workspace, '.oxlintrc.json'), JSON.stringify({ ...config, extends: presets }));
    writeFileSync(join(workspace, 'src/__test__/probe.test.ts'), `${NODE_CODE}\n`);
    for (const code of sources) writeFileSync(join(workspace, fileOf(code)), `${code}\n`);

    const { stdout } = spawnSync(process.execPath, [OXLINT, '--format=json', '.'], {
      cwd: workspace,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    const report = parseRecord(stdout);
    expect(report.number_of_files).toBe(sources.length + 1);
    for (const diagnostic of listOf(report.diagnostics)) {
      if (!isRecord(diagnostic)) continue;
      const rule = GUARD_RULE.exec(String(diagnostic.code))?.[0];
      const file = String(diagnostic.filename);
      if (rule !== undefined) violations.set(file, [...(violations.get(file) ?? []), rule]);
    }
  });

  afterAll(() => rmSync(workspace, { recursive: true, force: true }));

  it.each(STATIC_IMPORTS)('rejects the static import %s', (code) => {
    expect(violations.get(fileOf(code))).toEqual(['no-restricted-imports']);
  });

  it.each(DYNAMIC_IMPORTS)('rejects the dynamic import %s', (code) => {
    expect(violations.get(fileOf(code))).toEqual(['no-restricted-imports']);
  });

  it.each(NODE_GLOBALS)('rejects the Node global in %s', (code) => {
    expect(violations.get(fileOf(code))).toEqual(['no-restricted-globals']);
  });

  it.each(ALLOWED)('allows %s', (code) => {
    expect(violations.get(fileOf(code))).toBeUndefined();
  });

  it('does not apply to test files', () => {
    expect(violations.get('src/__test__/probe.test.ts')).toBeUndefined();
  });
});
