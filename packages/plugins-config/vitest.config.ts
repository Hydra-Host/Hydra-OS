import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    include: ['src/**/*.spec.ts'],
    // the first test of a file loads every plugin package, which passes 5 s on a loaded runner
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // a checkout's own operator root must not reach the tests; a test that needs a root sets its own.
    env: { HYDRAOS_PLUGIN_ROOT: '/nonexistent/hydraos-operator-root' },
  },
});
