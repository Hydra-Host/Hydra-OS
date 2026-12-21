import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const domTests = ['src/hooks/**/*.{test,spec}.ts', 'src/theme-*.spec.ts', 'src/view-transition.spec.ts'];

export default defineConfig({
  plugins: [react()],
  test: {
    globals: true,
    // the values of @repo/vite-config/vitest, written here because this package imports no workspace package
    testTimeout: 15_000,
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
