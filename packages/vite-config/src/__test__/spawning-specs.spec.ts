// proves which specs of the worker-thread project the guard reports as able to start a process, over an app tree
// that each case writes to a temporary directory.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { unitSpecsThatSpawn } from '../spawning-specs.js';

const UNIT = { include: ['src/**/*.spec.ts', 'src/**/*.test.ts', 'test/property/**/*.spec.ts'], exclude: [] };
const SPAWNS = "import { spawnSync } from 'node:child_process';\nspawnSync('true');\n";

const roots: string[] = [];

function appWith(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'spawning-specs-'));
  roots.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), text);
  }
  return root;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('unitSpecsThatSpawn', () => {
  it('reports a unit spec that imports a process module', () => {
    const app = appWith({
      'src/a/__test__/runs.spec.ts': SPAWNS,
      'src/a/__test__/bare.test.ts': "import { exec } from 'child_process';\n",
      'src/a/__test__/lazy.spec.ts': "const { execa } = await import('execa');\n",
      'src/a/__test__/pure.spec.ts': "import path from 'node:path';\n",
    });

    expect(unitSpecsThatSpawn(app, UNIT)).toEqual([
      { spec: 'src/a/__test__/bare.test.ts', through: ['src/a/__test__/bare.test.ts'] },
      { spec: 'src/a/__test__/lazy.spec.ts', through: ['src/a/__test__/lazy.spec.ts'] },
      { spec: 'src/a/__test__/runs.spec.ts', through: ['src/a/__test__/runs.spec.ts'] },
    ]);
  });

  it('leaves out the specs of the scripts project', () => {
    const app = appWith({
      'src/a/__test__/runs.script.spec.ts': SPAWNS,
      'src/a/__test__/runs.runtime.test.ts': SPAWNS,
    });

    expect(unitSpecsThatSpawn(app, UNIT)).toEqual([]);
  });

  it('leaves out an integration spec only when the exclude of the unit project names it', () => {
    const app = appWith({
      'src/a/__test__/runs.int.spec.ts': SPAWNS,
      'src/a/node_modules/dep/runs.spec.ts': SPAWNS,
    });

    expect(unitSpecsThatSpawn(app, UNIT)).toEqual([
      { spec: 'src/a/__test__/runs.int.spec.ts', through: ['src/a/__test__/runs.int.spec.ts'] },
    ]);
    expect(unitSpecsThatSpawn(app, { ...UNIT, exclude: ['**/*.int.spec.ts'] })).toEqual([]);
  });

  it('leaves out a file that the include of the unit project does not match', () => {
    const app = appWith({
      'src/a/__test__/runs.spec.ts': SPAWNS,
      'src/a/__test__/runs.test.ts': SPAWNS,
      'test/integration/runs.spec.ts': SPAWNS,
      'scripts/runs.spec.ts': SPAWNS,
    });

    expect(unitSpecsThatSpawn(app, { include: ['src/**/*.test.ts'], exclude: [] })).toEqual([
      { spec: 'src/a/__test__/runs.test.ts', through: ['src/a/__test__/runs.test.ts'] },
    ]);
    expect(unitSpecsThatSpawn(app, { include: ['test/integration/**/*.spec.ts'], exclude: [] })).toEqual([
      { spec: 'test/integration/runs.spec.ts', through: ['test/integration/runs.spec.ts'] },
    ]);
  });

  it('leaves out a spec that mocks the process module, and one that imports only its types', () => {
    const app = appWith({
      'src/a/__test__/mocked.spec.ts': `vi.mock('child_process', () => ({}));\n${SPAWNS}`,
      'src/a/__test__/typed.spec.ts': "import type { ChildProcess } from 'node:child_process';\n",
    });

    expect(unitSpecsThatSpawn(app, UNIT)).toEqual([]);
  });

  it('follows the test helpers that a spec imports, and no production module', () => {
    const app = appWith({
      'src/a/__test__/uses-helper.spec.ts': "import { run } from './helpers/run.js';\nimport '../service';\n",
      'src/a/__test__/helpers/run.ts': "export { run } from 'src/a/__test__/helpers/deep';\n",
      'src/a/__test__/helpers/deep.ts': SPAWNS,
      'src/a/service.ts': SPAWNS,
      'test/setup/tool.ts': SPAWNS,
      'test/property/uses-setup.spec.ts': "import '../setup/tool';\n",
    });

    expect(unitSpecsThatSpawn(app, UNIT)).toEqual([
      { spec: 'src/a/__test__/uses-helper.spec.ts', through: ['src/a/__test__/helpers/deep.ts'] },
      { spec: 'test/property/uses-setup.spec.ts', through: ['test/setup/tool.ts'] },
    ]);
  });

  it('drops a reviewed file, and a spec that has no other file left', () => {
    const app = appWith({
      'src/a/__test__/helper.ts': SPAWNS,
      'src/a/__test__/through-helper.spec.ts': "import './helper';\n",
      'src/a/__test__/both.spec.ts': `import './helper';\n${SPAWNS}`,
    });

    expect(unitSpecsThatSpawn(app, UNIT, ['src/a/__test__/helper.ts'])).toEqual([
      { spec: 'src/a/__test__/both.spec.ts', through: ['src/a/__test__/both.spec.ts'] },
    ]);
  });
});
