import { junitReporters } from '@repo/vite-config/vitest';
import path from 'path';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

const INVENTORY_SPECS = 'src/inventory/**/*.int.spec.ts';

// vitest lets VITEST_MAX_WORKERS replace the single worker that fileParallelism: false sets (see
// packages/database/vitest.config.ts), so the CI cap moves from the environment to the config.
const workerCap = Number(process.env.VITEST_MAX_WORKERS) || undefined;
delete process.env.VITEST_MAX_WORKERS;

export default defineConfig({
  test: {
    globals: true,
    reporters: junitReporters('api', 'int'),
    root: './',
    maxWorkers: workerCap,
    retry: process.env.CI ? 2 : 0,
    // The inventory specs read the whole marketplace catalog while they add and delete listed servers
    // in the shared database, so those files run one at a time.
    projects: [
      {
        extends: true,
        test: {
          name: 'parallel',
          include: ['src/**/*.int.spec.ts'],
          exclude: [INVENTORY_SPECS],
        },
      },
      {
        extends: true,
        test: {
          name: 'inventory',
          include: [INVENTORY_SPECS],
          fileParallelism: false,
        },
      },
    ],
  },
  plugins: [
    swc.vite({
      module: { type: 'es6' },
    }),
  ],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      src: path.resolve(__dirname, './src'),
    },
  },
});
