import { defineConfig } from 'vitest/config';

export default defineConfig({
  oxc: { decorator: { legacy: true } },
  test: {
    globals: true,
    include: ['src/**/*.test.ts'],
  },
});
