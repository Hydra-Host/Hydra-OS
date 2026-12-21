import { FRONTEND_TEST_TIMEOUT_MS } from '@repo/vite-config/vitest';
import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'backend',
          include: ['backend/**/__test__/**/*.spec.ts'],
          exclude: ['dist/**', 'node_modules/**', '**/*.int.spec.ts'],
          globals: false,
        },
        plugins: [
          swc.vite({
            jsc: {
              parser: { syntax: 'typescript', tsx: false, decorators: true, dynamicImport: true },
              transform: {
                legacyDecorator: true,
                decoratorMetadata: true,
              },
            },
            module: { type: 'es6' },
          }),
        ],
      },
      {
        test: {
          name: 'frontend',
          environment: 'jsdom',
          include: ['frontend/**/__test__/**/*.spec.tsx'],
          exclude: ['dist/**', 'node_modules/**'],
          globals: false,
          testTimeout: FRONTEND_TEST_TIMEOUT_MS,
          setupFiles: ['@repo/vite-config/vitest-dom-setup'],
        },
        plugins: [
          swc.vite({
            include: /\.[jt]sx?$/,
            exclude: [],
            jsc: {
              parser: { syntax: 'typescript', tsx: true, decorators: true, dynamicImport: true },
              transform: {
                legacyDecorator: true,
                decoratorMetadata: true,
                react: { runtime: 'automatic' },
              },
            },
            module: { type: 'es6' },
          }),
        ],
      },
    ],
  },
});
