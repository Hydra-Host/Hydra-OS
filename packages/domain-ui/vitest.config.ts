import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const domTests = ['src/hooks/**/use-*.{test,spec}.ts', 'src/components/commissioning/__test__/model.test.ts'];

export default defineConfig({
  plugins: [react()],
  test: {
    // above asyncUtilTimeout, so a slow findBy fails with its own error and not a test timeout
    testTimeout: 15_000,
    globals: true,
    pool: 'threads',
    projects: [
      {
        extends: true,
        test: {
          name: 'logic',
          environment: 'node',
          include: ['src/**/*.{test,spec}.ts'],
          exclude: domTests,
        },
      },
      {
        extends: true,
        test: {
          name: 'ui',
          environment: 'jsdom',
          setupFiles: ['./src/test/setup.ts'],
          include: ['src/**/*.{test,spec}.tsx', ...domTests],
        },
      },
    ],
  },
});
