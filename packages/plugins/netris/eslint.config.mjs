import { nestSyntaxConfig } from '@repo/eslint-config/nest-js';

export default [
  ...nestSyntaxConfig,
  {
    ignores: ['dist/**', 'backend/dist/**', 'eslint.config.mjs'],
  },
];
