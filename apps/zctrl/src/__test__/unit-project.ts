import { existsSync } from 'fs';
import path from 'path';

// test-corpus/ is absent from the public mirror: the goldens and the coverage floor they hold apply only where it exists
export const CORPUS_COMMITTED = existsSync(path.resolve(__dirname, '../../test-corpus'));

export const UNIT_PROJECT_FILES = {
  include: [
    'src/**/*.spec.ts',
    'src/**/*.test.ts',
    'test/integration/**/*.spec.ts',
    'test/property/**/*.spec.ts',
    'test/corpus-generators/**/*.spec.ts',
    'test/live/**/*.spec.ts',
  ],
  exclude: ['**/node_modules/**', '**/dist/**', ...(CORPUS_COMMITTED ? [] : ['src/**/*.golden.test.ts'])],
};
