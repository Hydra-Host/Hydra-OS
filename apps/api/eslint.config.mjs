import { nestJsConfig } from '@repo/eslint-config/nest-js';

export default [
  ...nestJsConfig,
  {
    ignores: ['.prettierrc.mjs', 'eslint.config.mjs', 'src/prisma/fixtures.d.ts'],
  },
  {
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@nestjs/axios',
                '@nestjs/microservices',
                '@nestjs/serve-static',
                '@nestjs/swagger',
                '@nestjs/throttler',
              ],
              message:
                'Deprecated: the hub ships this package only for operator-root plugins, until the SDK major that drops it.',
            },
          ],
        },
      ],
    },
  },
];
