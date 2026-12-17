import globals from 'globals';
import { config as baseConfig } from './base.js';

// Workspaces that run the typed rules in Oxlint need no second TypeScript service in ESLint.
export const nestSyntaxConfig = [
  ...baseConfig,
  {
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.jest,
      },
      sourceType: 'commonjs',
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
];

export const nestJsConfig = [
  ...nestSyntaxConfig,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'warn',
      '@typescript-eslint/no-unsafe-argument': 'warn',
    },
  },
];
