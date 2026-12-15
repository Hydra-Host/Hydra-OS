import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['**/__test__/**/*.spec.ts'],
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
});
