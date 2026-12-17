import { junitReporters, silentPassedInCi } from '@repo/vite-config/vitest';
import { tanstackRouter } from '@tanstack/router-plugin/vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'path';
import { defineConfig } from 'vitest/config';

const hookTests = 'src/hooks/**/*.{test,spec}.ts';

export default defineConfig({
  plugins: [
    tanstackRouter({
      target: 'react',
      // Unsplit, components load at import time, not as lazy chunks inside a test timeout (the build still splits).
      autoCodeSplitting: false,
    }),
    react(),
  ],
  test: {
    // the heavier jsdom specs run in about 120 ms locally and past five seconds on a busy ci runner
    testTimeout: 15_000,
    globals: true,
    silent: silentPassedInCi(),
    reporters: junitReporters('web'),
    pool: 'threads',
    projects: [
      {
        extends: true,
        test: {
          name: 'logic',
          environment: 'node',
          include: ['src/**/*.{test,spec}.ts'],
          exclude: [hookTests],
        },
      },
      {
        extends: true,
        test: {
          name: 'ui',
          environment: 'jsdom',
          include: ['src/**/*.{test,spec}.tsx', hookTests],
          setupFiles: ['./src/test/setup.ts'],
        },
      },
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
    },
  },
  resolve: {
    alias: {
      // the built sdk is commonjs, and its require gives the route hooks a second router with no provider context
      '@hydrahost/plugin-sdk/router': resolve(__dirname, '../../packages/plugin-sdk/src/router.ts'),
      '@': resolve(__dirname, './src'),
      '~': resolve(__dirname, './src'),
      'virtual:brand': resolve(__dirname, './src/brand-default.ts'),
    },
  },
});
