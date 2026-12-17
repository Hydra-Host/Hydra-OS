# `@repo/eslint-config`

`pnpm lint` runs each workspace's `lint` script through Turbo. Choose a preset in that script:

- `oxlint -c ../eslint-config/oxlint-base.json .` for a regular package. This maps the ESLint and typescript-eslint recommended rules and loads `eslint-plugin-turbo`.
- `oxlint --type-aware -c ../eslint-config/oxlint-nest.json .` for a NestJS package. The two additional rules use `tsrs`. It runs only the lint checks; `tsc` and `tsc6` still check and build the projects.
- `oxlint --type-aware -c ../eslint-config/oxlint-types.json . && eslint .` for Nest packages with local selectors or rules that have different semantics in Oxlint. Use `nestSyntaxConfig` in the workspace ESLint config to avoid loading TypeScript twice.
- `eslint .` for the React, accessibility and specialized ESLint configurations.

Paths above are relative to `packages/<name>`. Keep custom exclusions in the workspace command. Oxlint resolves config ignore patterns relative to the config file, not the workspace. The staged-file hook uses the root ESLint config.

`pnpm --filter @repo/eslint-config test` compares the effective ESLint rules for JS and TS with the Oxlint presets. Oxlint has no separate `no-dupe-args` or `no-octal` rule; strict mode rejects both constructs. Oxfmt sorts imports and Tailwind classes. Remove unused imports when lint reports them.
