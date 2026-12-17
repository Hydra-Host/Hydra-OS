import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: { decorator: { legacy: true } },
  test: {
    pool: 'threads',
    globalSetup: ['./src/__test__/hold-native-addons.ts'],
    globals: true,
    include: ['src/**/*.test.ts'],
  },
});
