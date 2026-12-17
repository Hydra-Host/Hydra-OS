import { junitReporters } from '@repo/vite-config/vitest';
import path from 'path';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    reporters: junitReporters('api'),
    root: './',
    // Worker threads in one process run these files faster than the default, a child process for each file.
    pool: 'threads',
    globalSetup: ['../../packages/auth/src/__test__/hold-native-addons.ts'],
    setupFiles: ['test/setup/mock-redis-bullmq.ts'],
    include: ['src/**/*.spec.ts', 'src/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/*.int.spec.ts'],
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
    alias: {
      '@': path.resolve(__dirname, './src'),
      src: path.resolve(__dirname, './src'),
    },
  },
});
