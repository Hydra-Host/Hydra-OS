import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

import { ALLOWED_IMPORTS, REJECTED_IMPORTS } from './plugin-frontend-specimens.js';

const REACT = join(import.meta.dirname, 'oxlint-react.json');
const ROOT_CONFIG = join(import.meta.dirname, '..', '..', '.oxlintrc.json');
const NODE_FS = "import { readFileSync } from 'node:fs';\nexport { readFileSync };\n";

const cwd = mkdtempSync(join(tmpdir(), 'plugin-frontend-'));
after(() => rmSync(cwd, { recursive: true, force: true }));
writeFileSync(join(cwd, '.oxlintrc.json'), JSON.stringify({ extends: [REACT] }));

function restrictedImports(files) {
  const dir = mkdtempSync(join(cwd, 'case-'));
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(join(dir, dirname(file)), { recursive: true });
    writeFileSync(join(dir, file), code);
  }
  const result = spawnSync('oxlint', ['--format=json', dir], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.ok(result.stdout.startsWith('{'), result.stderr || result.stdout);
  const { diagnostics, number_of_files } = JSON.parse(result.stdout);
  assert.equal(number_of_files, Object.keys(files).length);
  return diagnostics
    .filter(({ code }) => code === 'eslint(no-restricted-imports)')
    .map(({ filename }) => filename.slice(filename.indexOf('/', filename.indexOf('case-')) + 1))
    .sort();
}

const importing = (source) => `import x from '${source}';\nexport { x };\n`;

describe('plugin frontend imports', () => {
  it('flags server-only imports in frontend code and in the frontend manifest', () => {
    assert.deepEqual(
      restrictedImports({
        'frontend/builtin.tsx': NODE_FS,
        'frontend/subpath.tsx': importing('@repo/database/extensions/mac-address'),
        'frontend/testing.ts': importing('@hydrahost/plugin-sdk/testing'),
        'frontend/at-alias.tsx': importing('@/lib/api'),
        'plugin-frontend.ts': importing('@repo/database'),
      }),
      [
        'frontend/at-alias.tsx',
        'frontend/builtin.tsx',
        'frontend/subpath.tsx',
        'frontend/testing.ts',
        'plugin-frontend.ts',
      ],
    );
  });

  it('skips test files and backend code', () => {
    assert.deepEqual(
      restrictedImports({ 'frontend/__test__/widget.spec.ts': NODE_FS, 'backend/service.ts': NODE_FS }),
      [],
    );
  });

  it('reports every rejected specimen and none of the allowed ones', () => {
    const files = (prefix, sources) =>
      Object.fromEntries(sources.map((source, index) => [`frontend/${prefix}-${index}.tsx`, importing(source)]));
    const rejected = files('rejected', REJECTED_IMPORTS);
    assert.deepEqual(
      restrictedImports({ ...rejected, ...files('allowed', ALLOWED_IMPORTS) }),
      Object.keys(rejected).sort(),
    );
  });

  it('is part of the react preset only', () => {
    writeFileSync(join(cwd, '.oxlintrc.json'), JSON.stringify({ extends: [ROOT_CONFIG] }));
    try {
      assert.deepEqual(restrictedImports({ 'frontend/widget.tsx': NODE_FS }), []);
    } finally {
      writeFileSync(join(cwd, '.oxlintrc.json'), JSON.stringify({ extends: [REACT] }));
    }
  });
});
