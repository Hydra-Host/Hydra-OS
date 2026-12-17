import { junitReporters } from '@repo/vite-config/vitest';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    reporters: junitReporters('cli'),
    pool: 'forks',
    globals: true,
    include: ['src/**/*.test.ts'],
    testTimeout: 15_000,
    setupFiles: ['src/__test__/scratch-home.setup.ts'],
  },
});
