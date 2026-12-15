// Proves the browser-safety guard in packages/utils/eslint.config.mjs: it rejects Node, NestJS and zod
// imports and the Node globals in utils source, allows everything else, and leaves test files alone.
import { describe, expect, it } from 'vitest';
import { resolve } from 'node:path';

import { ESLint } from 'eslint';

const PACKAGE_ROOT = resolve(__dirname, '../..');
const GUARD_RULES = new Set(['no-restricted-imports', 'no-restricted-globals', 'no-restricted-syntax']);

const eslint = new ESLint({ cwd: PACKAGE_ROOT });

async function guardViolations(code: string, file = 'src/probe.ts'): Promise<string[]> {
  const results = await eslint.lintText(code, { filePath: resolve(PACKAGE_ROOT, file) });
  expect(results).toHaveLength(1);
  return results.flatMap((result) =>
    result.messages.flatMap((message) =>
      message.ruleId !== null && GUARD_RULES.has(message.ruleId) ? [message.ruleId] : [],
    ),
  );
}

describe('utils browser-safety lint guard', () => {
  it.each([
    "import { readFile } from 'node:fs';",
    "import { readFile } from 'fs';",
    "import { readFile } from 'fs/promises';",
    "import { posix } from 'path/posix';",
    "export { readFile } from 'node:fs/promises';",
    "import { Injectable } from '@nestjs/common';",
    "import { z } from 'zod';",
    "import { z } from 'zod/v4';",
  ])('rejects the static import %s', async (code) => {
    expect(await guardViolations(`${code}\n`)).toEqual(['no-restricted-imports']);
  });

  it.each([
    "await import('node:fs');",
    "await import('fs');",
    "await import('fs/promises');",
    "await import('@nestjs/common');",
    "await import('zod');",
    "await import('zod/v4');",
  ])('rejects the dynamic import %s', async (code) => {
    expect(await guardViolations(`export const loaded = ${code}\n`)).toEqual(['no-restricted-syntax']);
  });

  it.each(["export const size = Buffer.byteLength('x');", 'export const env = process.env.NODE_ENV;'])(
    'rejects the Node global in %s',
    async (code) => {
      expect(await guardViolations(`${code}\n`)).toEqual(['no-restricted-globals']);
    },
  );

  it.each([
    "import { isIpv4 } from './ipv4';",
    "import proxyAddr from 'proxy-addr';",
    "import { zodiac } from 'zodiac';",
    "import { extra } from 'zod-extra';",
    "import { copy } from 'fs-extra';",
    "import { nest } from '@nestjsx/crud';",
    "export const loaded = await import('./ipv4');",
    'export const processId = 1;',
  ])('allows %s', async (code) => {
    expect(await guardViolations(`${code}\n`)).toEqual([]);
  });

  it('does not apply to test files', async () => {
    const code = "import { readFile } from 'node:fs';\nimport { z } from 'zod';\nexport const env = process.env;\n";
    expect(await guardViolations(code, 'src/__test__/probe.test.ts')).toEqual([]);
  });
});
