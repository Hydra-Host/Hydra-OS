import { junitReporters } from '@repo/vite-config/vitest';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    reporters: junitReporters('local-lab-mcp'),
    globals: true,
    include: ['src/**/*.test.ts'],
  },
});
