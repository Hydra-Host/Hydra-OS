import { junitReporters } from '@repo/vite-config/vitest';
import { existsSync } from 'fs';
import path from 'path';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// test-corpus/ is absent from the public mirror: the goldens and the coverage floor they hold apply only where it exists
const corpusCommitted = existsSync(path.resolve(__dirname, 'test-corpus'));

export default defineConfig({
  test: {
    globals: true,
    reporters: junitReporters('zctrl'),
    root: './',
    pool: 'threads',
    setupFiles: ['test/setup/mock-redis-bullmq.ts'],
    include: [
      'src/**/*.spec.ts',
      'src/**/*.test.ts',
      'test/integration/**/*.spec.ts',
      'test/property/**/*.spec.ts',
      'test/corpus-generators/**/*.spec.ts',
      'test/live/**/*.spec.ts',
    ],
    exclude: ['**/node_modules/**', '**/dist/**', ...(corpusCommitted ? [] : ['src/**/*.golden.test.ts'])],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      include: ['src/redfish/**/*.ts', 'src/oob/**/*.ts'],
      exclude: ['**/__test__/**', '**/*.spec.ts', '**/*.test.ts'],
      thresholds: corpusCommitted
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
    alias: {
      '@': path.resolve(__dirname, './src'),
      src: path.resolve(__dirname, './src'),
    },
  },
});
