# `@repo/eslint-config`

The shared Oxlint presets. `pnpm lint` runs the `lint` script of each workspace through Turbo. A workspace names its preset in the `extends` of its `.oxlintrc.json`:

- `oxlint-base.json` for a regular package, with `oxlint .` as the script.
- `oxlint-react.json` for React code, with `oxlint .`. It adds the React, hooks and JSX rules, the browser globals and the import block of plugin frontends.
- `oxlint-nest.json` for a NestJS package, with `oxlint --type-aware .`. The two typed rules use `tsrs`. It runs only the lint checks; `tsc` checks the types.
- `oxlint-types.json` holds the two typed rules alone.

Keep the exceptions of a workspace in its own `.oxlintrc.json`: Oxlint resolves `ignorePatterns` relative to the config file.

- Oxlint does not inherit `env` or `settings` through `extends`. A preset sets `env` in an `overrides` entry for `**/*`, which it does inherit.
- In a `no-restricted-imports` group, `@scope/*` matches one path segment. Write `@scope/**` to match subpaths too.
- A later override replaces the options of a rule that an earlier one set. It does not merge them.
- `oxlint-plugin.js` adds `hydraos/no-restricted-syntax`, which takes the selectors of the ESLint rule of the same name.

`eslint` is a dependency of this package only because `eslint-plugin-turbo` and `eslint-plugin-react`, which Oxlint loads for one rule each, name it as a peer. Nothing runs it.

`pnpm --filter @repo/eslint-config test` lints small fixtures with each preset. Oxfmt sorts imports and Tailwind classes. Remove unused imports when lint reports them.
