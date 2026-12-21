import { junitReporters, unitAndScriptProjects } from '@repo/vite-config/vitest';
import { workspaceDist } from '@repo/vite-config/workspace-dist';
import path from 'path';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

import { CORPUS_COMMITTED, UNIT_PROJECT_FILES } from './src/__test__/unit-project';
import { KEEP_SOURCE } from './test/setup/workspace-keep-source';

const workspace = workspaceDist(__dirname, { keepSource: KEEP_SOURCE });

export default defineConfig({
  test: {
    globals: true,
    reporters: junitReporters('zctrl'),
    root: './',
    server: { deps: { external: workspace.external } },
    setupFiles: ['test/setup/mock-redis-bullmq.ts'],
    projects: unitAndScriptProjects({
      pool: 'threads',
      ...UNIT_PROJECT_FILES,
    }),
    coverage: {
      // the ci test jobs set this; `pnpm test:cov` runs the same floor locally
      enabled: ['true', '1'].includes(process.env.ZCTRL_COVERAGE ?? ''),
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/redfish/**/*.ts', 'src/oob/**/*.ts'],
      exclude: ['**/__test__/**', '**/*.spec.ts', '**/*.test.ts'],
      thresholds: CORPUS_COMMITTED
        ? {
            perFile: true,
            'src/redfish/**/*.ts': { statements: 36.2, functions: 50, lines: 36.84 },
            'src/oob/**/*.ts': { statements: 3.22, functions: 6.25, lines: 3.27 },
          }
        : undefined,
    },
  },
  plugins: [
    swc.vite({
      module: { type: 'es6' },
    }),
  ],
  resolve: {
    alias: [
      ...workspace.alias,
      { find: '@', replacement: path.resolve(__dirname, './src') },
      { find: 'src', replacement: path.resolve(__dirname, './src') },
    ],
  },
});
