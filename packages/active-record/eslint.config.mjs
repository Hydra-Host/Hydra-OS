import { nestSyntaxConfig } from '@repo/eslint-config/nest-js';

export default [
  ...nestSyntaxConfig,
  {
    ignores: ['dist/**', 'eslint.config.mjs'],
  },
];
