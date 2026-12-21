// lists the specs of the worker-thread project that can start a real process. A new one fails until it takes the
// *.script.spec.ts name or mocks the process module; an entry here states why the file stays in that project.
import path from 'node:path';

import { unitSpecsThatSpawn } from '@repo/vite-config/spawning-specs';
import { describe, expect, it } from 'vitest';

import { UNIT_PROJECT_FILES } from './unit-project';

const REVIEWED: Record<string, string> = {
  'src/redfish/__test__/corpus/corpus-config.ts': 'runs git only when REDFISH_CORPUS_DIR is set, which no test run sets',
};

describe('specs of the worker-thread project', () => {
  it('holds no spec that imports a process module without a mock', () => {
    expect(unitSpecsThatSpawn(path.resolve(__dirname, '../..'), UNIT_PROJECT_FILES, Object.keys(REVIEWED))).toEqual([]);
  });
});
