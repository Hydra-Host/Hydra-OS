import { junitReporters, unitAndScriptProjects } from '@repo/vite-config/vitest';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vitest/config';

import { UNIT_PROJECT_FILES } from './src/__test__/unit-project';

const textAssetLoader = (): Plugin => ({
  name: 'inline-text-assets',
  load(id) {
    if (/\.(njk|service|sh)$/.test(id)) {
      const content = readFileSync(id, 'utf-8');
      return `export default ${JSON.stringify(content)};`;
    }
    return null;
  },
});

export default defineConfig({
  plugins: [textAssetLoader()],
  test: {
    reporters: junitReporters('live-agent'),
    // these tests start bash and a loaded runner takes over the 5 s default
    testTimeout: 30_000,
    setupFiles: ['src/test-setup.ts'],
    projects: unitAndScriptProjects({
      pool: 'threads',
      ...UNIT_PROJECT_FILES,
    }),
  },
});
