import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    pool: 'threads',
    // schema and contract specs hold no module state, so a worker loads the contract once for all its files
    isolate: false,
    globals: true,
    include: ['src/**/*.test.ts'],
  },
});
