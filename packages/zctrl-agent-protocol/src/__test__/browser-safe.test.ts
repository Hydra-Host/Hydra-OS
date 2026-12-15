// The web SPA bundles this package through plugin schemas, so no source file may import a Node built-in.
import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, relative, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const SRC = resolve(__dirname, '..');
const BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, '')));
// Every specifier of a static `from`, a side-effect import, a dynamic import or a require.
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__test__' ? [] : sourceFiles(path);
    return /\.ts$/.test(entry.name) && !/\.(test|spec)\.ts$/.test(entry.name) ? [path] : [];
  });
}

function builtinImports(text: string): string[] {
  return [...text.matchAll(SPECIFIER)].flatMap(([, spec = '']) =>
    spec.startsWith('node:') || BUILTINS.has(spec.split('/')[0] ?? '') ? [spec] : [],
  );
}

describe('zctrl-agent-protocol source', () => {
  it('finds every import form of a built-in', () => {
    expect(
      builtinImports(
        [
          "import { createHash } from 'node:crypto';",
          "import { createHash } from 'crypto';",
          "import 'node:fs';",
          "const m = await import('fs/promises');",
          "const p = require('path');",
          "import { z } from 'zod';",
          "import { parseCidrSpan } from '@repo/utils';",
        ].join('\n'),
      ),
    ).toEqual(['node:crypto', 'crypto', 'node:fs', 'fs/promises', 'path']);
  });

  it('imports no Node built-in', () => {
    const offenders = sourceFiles(SRC).flatMap((file) =>
      builtinImports(readFileSync(file, 'utf8')).map((spec) => `${relative(SRC, file)}: ${spec}`),
    );
    expect(offenders).toEqual([]);
  });
});
