import { junitReporters, unitAndScriptProjects } from '@repo/vite-config/vitest';
import { workspaceDist } from '@repo/vite-config/workspace-dist';
import path from 'path';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

import { UNIT_PROJECT_FILES } from './src/__test__/unit-project';
import { KEEP_SOURCE } from './test/setup/workspace-keep-source';

const workspace = workspaceDist(__dirname, { keepSource: KEEP_SOURCE });

export default defineConfig({
  test: {
    globals: true,
    reporters: junitReporters('api'),
    root: './',
    server: { deps: { external: workspace.external } },
    setupFiles: ['test/setup/mock-redis-bullmq.ts'],
    projects: unitAndScriptProjects({
      // Worker threads in one process run these files faster than the default, a child process for each file.
      pool: 'threads',
      globalSetup: ['../../packages/auth/src/__test__/hold-native-addons.ts'],
      ...UNIT_PROJECT_FILES,
    }),
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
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
