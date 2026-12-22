# @hydrahost/plugins-config

The hub's plugin registry. At boot it finds the plugin packages, merges their settings from presets,
the operator file and the environment, decides which plugins are enabled, and validates their
settings. The hub imports it once. A configuration error throws during that import, so the hub fails
boot instead of running with a broken plugin.

## Exports

The subpaths have different jobs. Only the root builds the registry when it is imported.

| Subpath      | Export                   | Content                                                                                                                                                                                                                                     |
| ------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.`          | default                  | One `{ plugin, enabled, settings }` entry for each discovered package that has a backend manifest, enabled or not                                                                                                                           |
| `.`          | `frontendKinds`          | The frontend kind of each enabled plugin, by plugin id. `GET /api/v1/plugins/enabled` returns it                                                                                                                                            |
| `.`          | `enabledFrontendPlugins` | The id, version and `operatorOnly` of each enabled plugin that has a frontend. `GET /api/v1/plugins/enabled` returns it as `plugins`                                                                                                        |
| `.`          | `pluginStatus`           | The hub SDK version, the config layers in merge order and one row per discovered package with why it is on or off and the source of each setting, never a value. `GET /api/v1/plugins/status` returns it to the instance operator and staff |
| `.`          | `contractBindings`       | The contract binding table: one row per contract, and per key of a `one-per-key` contract, with its provider, candidates and reason, plus the boot problems                                                                                 |
| `.`          | `assertContractBindings` | The boot check. It throws a `ContractBindingError` that lists every fail-level problem. Otherwise it logs one `contract <id>: …` line per row and each notice                                                                               |
| `./frontend` | default                  | The frontend manifests from the generated barrel, in sidebar order. The web app imports it and mounts only the plugins that the hub reports as enabled                                                                                      |
| `./config`   | `defineConfig`           | The typed helper for a TypeScript operator file. Its `types` condition points at the source `src/config.ts`, which an operator file in the repo imports by path, so it needs no build                                                       |
| `./brand`    | `resolveBrand`           | The one enabled package with a `hydraos.brand` key, or `null` for the core Hydra OS brand. Two enabled brands throw. It loads no Nest code                                                                                                  |
| `./docs`     | `resolvePluginDocs`      | The docs folder of each enabled package with a `hydraos.docs` key, by plugin id. It throws naming the package when the folder is missing. It loads no Nest code                                                                             |

The full BOSS edition needs two variables. `HYDRAOS_PLUGIN_MANAGED_EDITION_ENABLED=false` turns the
managed edition off, and `HYDRAOS_BASE_PRESET=@hydrahost/preset-recommended` replaces the managed
base preset with the public one. The first alone fails boot: the managed base preset binds the five
policy contracts to `managed-edition`, and `bind` refuses a disabled plugin.
The recommended preset grants only the public plugins, so a private plugin that stays enabled still
needs its items through `HYDRAOS_PLUGIN_<ID>_GRANTS`, or `HYDRAOS_PLUGIN_<ID>_ENABLED=false`, or a
base preset of the install that grants them. `HH_FORCE_BOSS=true` sets the two variables through the
launch release and logs a deprecation warning; it names such a preset when the install holds one,
and the recommended preset when it does not.

## How discovery works

```mermaid
flowchart TD
  deps["dependencies and optionalDependencies of plugins-config"] --> candidates["Candidate packages"]
  root["dependencies and optionalDependencies of the operator root"] --> candidates
  file["Operator file (hydraos.config.*)"] -->|"plugins[].package"| candidates
  candidates --> key{"hydraos key in package.json?"}
  key -->|"no key, or not installed"| skipped["Skipped. Boot fails if the operator file lists it"]
  key -->|yes| discovered["Discovered package: key, manifest"]
  discovered --> layers
  subgraph layers["Layers, lowest first"]
    direction TB
    presets["1. Base preset (HYDRAOS_BASE_PRESET)"] --> extends["2. Operator file extends"]
    extends --> plugins["3. Operator file plugins"]
    plugins --> database["4. Database layer (newest applied revision)"]
    database --> overlay["5. HYDRAOS_PLUGIN_*_ENABLED and _SETTINGS"]
  end
  layers --> rule["Enable rule"]
  rule --> contracts["Contract bindings: bind and the prefer record"]
  contracts --> validate["Validate the settings of each enabled plugin"]
  validate --> registry["Registry: entries, frontendKinds and contracts"]
```

1. **Candidates.** The candidates are the `dependencies` and `optionalDependencies` of this package
   and of the operator root, plus each `package` that the operator file lists. There is no
   `node_modules` scan. `HYDRAOS_PLUGIN_ROOT` names the operator root. Without it, the root is
   `plugins/` beside `pnpm-workspace.yaml`, and a missing root holds no plugins. A package in both
   lists fails discovery, and the message names the package and the root.
2. **Key.** `src/discover.ts` resolves `<package>/package.json` and reads its `hydraos` key with
   `readHydraosPackageMeta` from `@hydrahost/plugin-sdk`. When the package's `exports` map does not
   export `package.json`, it resolves the package entry and walks up to the nearest `package.json`.
   Reading the key runs no plugin code.
   Before it validates a `hydraos` key, discovery checks the package's `@hydrahost/plugin-sdk` peer
   range against the hub's SDK version. A range that excludes it fails, so a key field from a later
   SDK reports the range and not a schema error. A package with no SDK peer passes, and a package
   with no key gets no range check.
   - A dependency without a key, such as the SDK or `zod`, is ignored without a log line.
   - A dependency that is not installed is skipped with `plugin <package> not installed — skipped`.
   - A package that a config layer lists (the base preset, an `extends` preset or the operator
     file) must be installed and must have a key. If not, boot fails and names the package and
     the layer.
3. **Manifest.** When the key has `backend`, discovery loads the default export of that subpath
   (`"."` for every plugin in this repo). It must be a plugin manifest whose `id` is the key's `id`.
   A load that throws fails boot, with one exception: a package that is statically disabled. That
   is when the highest layer that sets its `enabled` sets `false`, or when no layer sets `enabled`
   and the key says `enable: false`. A when-configured package with no explicit value is not
   statically disabled. Discovery
   logs one warning with the package and the first line of the error, and registers a stub
   manifest `{ id, version }` from the key and `package.json`. The stub has no `schemaName`,
   `migrationsDir`, `permissions` or `configSchema`, so the migrator, the permission merge and the
   settings validation all skip it. `loadPluginsConfig(undefined, { strict: true })`, which the hub
   image build runs, and the generator have no exception.

The key schema is `hydraosPackageMetaSchema` in `packages/plugin-sdk/src/package-meta.ts`. Its
`enable` field sets the default state. `rank` orders the frontends in the sidebar. `frontend.entry`
is the subpath that the generated barrel imports, and `frontend.kind` goes to `frontendKinds`.

## Layers

`src/hydraos-config.ts` merges the base preset, the `extends` presets and the operator file.
It adds the [database layer](#database-layer) above them when `management` is not `off`.
`src/assemble.ts` adds the overlay. The five layers merge by package name, and a higher layer wins.

| Order       | Layer                                                            | Applies                                                                                                |
| ----------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| 1 (lowest)  | The base preset, the package that `HYDRAOS_BASE_PRESET` names    | When the variable is not blank, also when no operator file exists                                      |
| 2           | The presets in the operator file's `extends`                     | In listed order. A later preset wins over an earlier one                                               |
| 3           | The operator file's `plugins`                                    | Always                                                                                                 |
| 4           | The database layer, the newest applied revision                  | When `management` is not `off`. See [Database layer](#database-layer)                                  |
| 5 (highest) | `HYDRAOS_PLUGIN_<ID>_ENABLED` and `HYDRAOS_PLUGIN_<ID>_SETTINGS` | When the variable is set and not blank. `<ID>` is the plugin id in upper case, `-` changed to `_`      |
| 5 (union)   | `HYDRAOS_PLUGIN_<ID>_GRANTS`                                     | When set and not blank: a comma-separated list of `<kind>:<value>` items that joins the `grants` union |

A layer that sets `enabled` replaces it. `settings` objects merge key by key, and arrays and scalars
are replaced. For each contract, the `prefer` list of the highest layer replaces the lists below it.
`bind` merges by contract and key, as [Contract bindings](#contract-bindings) shows. `grants` is a
union per plugin id: no layer removes an item, and the lowest layer that names an item is its source.

- The base preset is the lowest layer and applies whatever the state of managed-edition. The images
  name `@hydrahost/preset-recommended` at build time, the public preset that this package lists as a
  dependency, and the managed images replace it with `@hydrahost/managed-edition/preset`. The
  recommended preset grants the public plugins their capabilities, and the managed preset extends
  it with the grants of the private ones.

## Database layer

An operator can edit the plugin config on the Plugins page. The hub stores each applied change set
as a numbered revision in its database, and the newest revision is one more layer. It merges after
the operator file and before the overlay, with the same merge rules:

```
base preset → extends presets → operator file → database layer → overlay
```

The `management` key turns the layer on. Only a static layer sets it: a preset, the operator file,
or `HYDRAOS_PLUGIN_MANAGEMENT`, which wins over both. A revision cannot set it.

| Value    | Effect                                                                                                              |
| -------- | ------------------------------------------------------------------------------------------------------------------- |
| `off`    | The code default. The write routes answer 404, and the loader does not open the snapshot                            |
| `config` | The loader merges the layer, and the write routes work for enable state, settings, bindings, preferences and grants |
| `full`   | The same as `config` today. It also covers the plugin package list when the hub manages that list                   |

`@hydrahost/preset-recommended` sets `config`. `full` is reserved and does the same as `config` in this release. `@hydrahost/managed-edition/preset` sets `off`.

The loader is synchronous and cannot query the database, so it reads the layer from a file:

- `src/scripts/write-plugin-layer-snapshot.ts` in `apps/api` runs before each hub start. It writes
  the applied revision to the file that `HYDRAOS_PLUGIN_LAYER_SNAPSHOT` names, and removes the file
  when the layer is off. The Docker entrypoint and the devenv hub command run it.
- `src/layer-snapshot.ts` reads that file. An unset variable or an absent file gives no layer, so
  each other process that imports this package loads the static layers only.
- The hub preflight compares the snapshot with the database. A revision exists and the snapshot is
  absent or holds another revision: the boot stops and names the step. No revision and no snapshot:
  the hub boots.
- `HYDRAOS_PLUGIN_DB_LAYER=off` boots without the layer. A number boots with that revision.

A revision takes effect at the next hub start. The hub does not restart itself. A value that the
overlay sets is locked: an edit of it gets a 400 that names the variable. `grants` stay a union, so
the layer adds grants and cannot remove a grant of a lower layer.

`src/check.ts` runs the assemble and assert steps of the boot on a candidate layer, and
`src/layer-diff.ts` lists the changes between two layer documents. The operator guide is
`apps/docs/content/extend/managing-plugins.mdx`.

## Enable rule

```text
enabled = HYDRAOS_PLUGIN_<ID>_ENABLED ?? merged entry enabled ?? default from hydraos.enable
```

| `hydraos.enable`    | Default                                                               |
| ------------------- | --------------------------------------------------------------------- |
| `true` or absent    | Enabled                                                               |
| `false`             | Disabled                                                              |
| `"when-configured"` | Enabled when the plugin's `configSchema` parses the merged `settings` |

Each plugin schema reads its own environment variables through `envDefault` from
`@hydrahost/plugin-sdk`, so a when-configured plugin turns on when its variables are set. This
package reads no plugin variable.

After the rule:

1. A when-configured plugin whose settings fail stays disabled. It logs one warning that names the
   first failing field, but only when one of its own variables is set or the operator file or the
   overlay gives it settings. Its own variables are the first name of each `envDefault` that no
   other candidate schema reads. When nothing is set, it stays disabled without a log line.
2. A plugin that declares gates (`allowedGates`) fails boot instead of the warning when every failing
   field was given a value. A disabled gate plugin registers no handler, and the gate bus passes a
   gate that has no handler.
3. The settings of each enabled plugin must parse against its `configSchema`. If not, boot fails
   with `Plugin "<id>" config validation failed:` and one line for each issue.
4. When a plugin's `configSchema`, with its effects unwrapped, is an object, each merged settings
   key that the object does not define logs `plugin <id> ignores unknown setting <key> from
   <layer>`. The layer is the base preset, the `extends` preset, the operator file path or the
   overlay variable that set the key. A plugin with no settings schema and non-empty settings logs
   `plugin <id> has no settings schema and ignores settings from <layer>`. The warnings never print
   a value, boot continues, and a stub entry skips both checks.

Boot also fails when two packages declare the same id, or when two ids map to the same `<ID>`. It
also fails when a manifest's `schemaName` is not `plugin_` plus the id with each `-` changed to
`_`, and the error names the plugin, the actual name and the expected name. An overlay variable
that names no discovered plugin logs a warning and is ignored.

## Contract bindings

`src/resolve-contracts.ts` turns the contract declarations of the enabled plugins and the `bind` and
`prefer` keys of the layers into one row for each contract. A `one-per-key` contract gets one row
for each key. `assemblePluginsConfig` runs it after the enable rule.

| Key      | Shape                                                                                      | Merge                                                     |
| -------- | ------------------------------------------------------------------------------------------ | --------------------------------------------------------- |
| `bind`   | `{ "<contract id>": "<plugin id>" }`, or `{ "<contract id>": { "<KEY>": "<plugin id>" } }` | The highest layer wins for each contract and for each key |
| `prefer` | `{ "<contract id>": ["<plugin id>", ...] }`                                                | The highest layer's list replaces the lower lists         |

```mermaid
flowchart TD
  row["One row for each contract, or for each key"] --> bound{"Does a bind entry name a candidate?"}
  bound -->|yes| bind["bind"]
  bound -->|no| count{"How many candidates?"}
  count -->|none| fallback["owner-fallback, or no-candidate"]
  count -->|"one or more, explicit selection"| explicit["explicit-unbound: boot fails"]
  count -->|"one, auto selection"| only["only-candidate"]
  count -->|"several, auto selection"| prefer{"Does a prefer entry name a candidate?"}
  prefer -->|yes| preferred["prefer"]
  prefer -->|no| contest["contest: boot fails"]
```

A `many` contract keeps every candidate (`every-candidate`), and each record picks its own. With
no candidate, its reason is `no-candidate`.

- Declaration problems (`A1` to `A11`) throw during assembly. The image build and every script
  that imports the registry fail on them.
- Binding problems (`B1` to `B8`, `R1`) wait for `assertContractBindings`, which only the hub and
  admin-api boot call. A script that imports the registry still runs.
- `bind` is strict in every layer, presets too: an entry that names a plugin that is not a candidate
  fails boot. `prefer` is lenient: an entry that is not a candidate logs an info line, and the next
  entry is tried.
- No message prints a setting value. The environment overlay sets no `bind` and no `prefer`.

## Grants

`src/resolve-grants.ts` checks, for each enabled plugin, that every item of
`declaredCapabilities(manifest)` has a grant. `assemblePluginsConfig` runs it after the contract
bindings. An item is `<kind>:<value>` with the kind `gate`, `csp`, `db`, `route` or `csp-staff`, and `isCapabilityItem`
from the SDK is the one grammar: a kind, a colon, then one token with no space, `;` or `,`.

| Key      | Shape                                        | Merge                                                                                                  |
| -------- | -------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `grants` | `{ "<plugin id>": ["<kind>:<value>", ...] }` | A union per plugin id in layer order, each item once. The first layer that names an item is its source |

One check runs per kind, in a table keyed on `CapabilityKind`, so a new kind fails to compile until
it has a check. `gate` and `csp` need the item in the granted set. `db` needs `db:full` in the set.
`route` needs a `route:public:` item in the set. `csp-staff` needs the item in the set, and a `csp` item
does not cover it.
The check records one row per enabled plugin: `{ pluginId, declared, granted, missing, sources }`,
where `sources` maps each granted item to its layer label. The rows are the `grants` array of
`pluginStatus`.

| Code | Level | Case                                                                                                 |
| ---- | ----- | ---------------------------------------------------------------------------------------------------- |
| `G1` | fail  | A declared item has no grant                                                                         |
| `G2` | warn  | A granted item that the plugin does not declare; ignored                                             |
| `G3` | info  | A grant for a plugin id that no installed package has                                                |
| `G4` | fail  | A grant variable holds an item that is not `<kind>:<value>`                                          |
| `G5` | fail  | A declared item holds a space, `;` or `,`                                                            |
| `G6` | fail  | The package depends on `@repo/active-record`, and the manifest does not declare `dataAccess: 'full'` |

`G6` reads the `package.json` of the plugin and not its imports. `dependencies`, `peerDependencies`
and `optionalDependencies` count. `devDependencies` do not, because a production install has none.
A record reads through the full host client, so the plugin declares `dataAccess: 'full'` and a
layer grants `db:full`. With the declaration and no grant, the plugin gets a `G1`.

`assertCapabilityGrants` throws `CapabilityGrantError` on a `G1`, a `G4`, a `G5` or a `G6` and logs the
rest. The hub preflight and the admin-api boot call it beside `assertContractBindings`. A script
that imports the registry still runs. The error has the layout of the binding error: a header line,
then one bullet per problem with the continuation lines indented. One problem lists every missing
item of a plugin, so its fix block is complete:

```text
capability grants failed (1 problem):
  • Plugin "acme-billing" declares gate:provision.authorize, and no layer grants it.
    Fix: add this to /etc/hydraos/hydraos.config.json:
      "grants": { "acme-billing": ["gate:provision.authorize"] }
    Or set HYDRAOS_PLUGIN_ACME_BILLING_GRANTS=gate:provision.authorize
    Or disable it: HYDRAOS_PLUGIN_ACME_BILLING_ENABLED=false
```

With no operator file, the fix line says to create `hydraos.config.json` and point `HYDRAOS_CONFIG`
at it. A `.ts` or `.js` file gets a `grants: { ... },` line instead of the JSON.

`capabilitiesOf(manifest, granted)` builds the `PluginCapabilities` of a plugin, `{ gates, csp,
dataAccess, publicRoutes, staffCsp }`, as declared ∩ granted, where `publicRoutes` holds each id of
`routePolicy.public` that has a `route:public:<id>` grant, and `staffCsp` holds each source of the manifest
field `staffCsp` that has a `csp-staff:<source>` grant. `AssembledRegistry` carries them in
`capabilities`, a map keyed by plugin id, and not on `PluginConfigEntry`, which is a stable SDK
type. The hub seeds the gate allowlist, the app Content-Security-Policy and each document policy
from that map. After a passing check the intersection equals the declaration of every enabled
plugin. A grant is not a sandbox: a plugin runs in the hub process, and the map records what the
operator accepted.

`@hydrahost/preset-recommended` grants the public in-tree plugins their declared items, and the
managed preset adds the private ones. The registry goldens of both editions pin each
preset's grant set to the declared set of every plugin it names, so a new declaration fails a
golden before it fails a boot.

## The generator

`scripts/generate-optional-frontend.mjs` runs before each compile of this package. The `typecheck`
and `dev` scripts run `generate`, and `build` runs `generate --schema`. The generator finds the same
candidates as discovery, so it loads the operator file, and a file that fails to load fails the
build. The generator writes four files in this package and, for an operator root, two files in
the root. None of them is committed.

```mermaid
flowchart LR
  keys["Keys of the candidate packages"] --> barrel["src/optional-frontend.generated.ts"]
  keys --> types["src/config-env.generated.d.ts"]
  keys --> css["src/plugin-sources.generated.css"]
  keys -->|"operator root only"| shim["<root>/.hydraos/frontends.generated.mjs"]
  shim --> barrel
  manifests["Manifests of the candidate packages"] -->|"--schema only"| schema["dist/hydraos.config.schema.json"]
  barrel --> frontend["./frontend, in sidebar order"]
  types --> config["./config, defineConfig"]
  css --> sources["./plugin-sources.css, Tailwind @source"]
  schema --> json["$schema in hydraos.config.json"]
```

| File                                                   | Content                                                                                                                       | Written by                      |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `src/optional-frontend.generated.ts`                   | `frontendManifests`: the manifest from the `frontend.entry` of each candidate whose key has `frontend`, by `rank`, then by id | Every run                       |
| `src/config-env.generated.d.ts`                        | One `import type {} from '<package>/config'` for each candidate that exports `./config`                                       | Every run                       |
| `src/plugin-sources.generated.css`                     | One Tailwind `@source` for each candidate whose key has `frontend`                                                            | Every run                       |
| `<root>/.hydraos/frontends.generated.mjs` and `.d.mts` | The frontend manifest of each operator-root package, which the barrel imports through a relative path                         | Every run with an operator root |
| `dist/hydraos.config.schema.json`                      | The JSON schema of the operator file, with the settings schema of each candidate                                              | `--schema` (`build`)            |

Only the schema runs plugin code. The other files come from the keys alone. The schema needs each
candidate's `configSchema`, so `--schema` loads every manifest, and only `build` passes it, after
the plugins are built.

### Sidebar order

The barrel lists the frontends by `hydraos.rank`, lowest first. A frontend without a rank comes
after the ranked ones, and a tie sorts by id. `src/frontend.ts` keeps that order, and the sidebar
renders it. A new plugin picks its place with `rank`, and no list in this package changes.

### Typed operator file

A TypeScript operator file imports `defineConfig` from `./packages/plugins-config/src/config.ts`
by path. The settings types reach it in three steps:

1. A plugin with a `configSchema` exports a type-only `./config` subpath. Its `config.d.ts`
   augments `PluginSettings` from `@hydrahost/plugin-sdk` under the plugin's package name with
   `z.input<typeof Schema>`, the shape that the schema accepts. A field with a default is optional.
2. The generator imports each `./config` subpath in `src/config-env.generated.d.ts`. `src/config.ts`
   references that file, so the augmentations join every program that imports `config.ts`.
3. `defineConfig` checks each entry. For a package in `PluginSettings`, a wrong type or an unknown
   setting is a compile error. Any other package accepts any settings.

Run `pnpm --filter @hydrahost/plugins-config generate` after you add a dependency or list a new
package, so the types file includes it.

`hydraos.config.example.ts` and `hydraos.config.example.json` at the repo root show both forms with
`extends`, one entry and one grant. The loader reads neither file.

### JSON schema

A JSON operator file gets the same check from an editor when its `$schema` names
`dist/hydraos.config.schema.json`. The hub image holds it at
`/app/packages/plugins-config/dist/hydraos.config.schema.json`. In a checkout,
`pnpm --filter @hydrahost/plugins-config build` writes it to `packages/plugins-config/dist/`. The
loader accepts and ignores `$schema`.

- The top level and each entry use the loader's own schemas, so a key that the loader rejects is an
  error.
- The `settings` of an entry follow the settings schema of its package, through an
  `if`/`then` rule per candidate. A package with no settings schema accepts any settings.
- The file has no defaults. The generator drops each Zod default without calling it, because an
  `envDefault` default reads the generator's environment and would write its values into the file.
- A pipe is described by its input side. An explicit `""` for an optional piped field passes, as
  it does at boot. An editor therefore does not flag a malformed value in such a field, but boot
  still validates it.

## Tests that pin this

| Behavior                                                                                                                                                                                                                                      | Test                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| Each plugin directory has a key whose id is the directory name, and each `@hydrahost` dependency exports its `package.json`                                                                                                                   | `src/package-keys.spec.ts`                                                   |
| Candidates, the key read without plugin code, the exports fallback, keyless and missing packages, the disabled stub for a statically disabled package that throws on load, one row per source, and the boot failure for a when-configured one | `src/discover.spec.ts`                                                       |
| Layer order, the enable rule, warnings, gate failures, unknown settings keys, settings for a plugin without a schema, the `schemaName` rule, validation and duplicate ids                                                                     | `src/assemble.spec.ts`                                                       |
| Overlay variable names and values                                                                                                                                                                                                             | `src/overlay.spec.ts`                                                        |
| Operator file lookup, the base preset with and without an operator file, `extends`, the merge rules, the source layer of `enabled` and of each settings key, and the turbo inputs                                                             | `src/hydraos-config.spec.ts`                                                 |
| The exports, the boot log lines, the dropped legacy variables, the two-variable edition switch, `HH_FORCE_BOSS` with a managed edition that fails to load, and strict mode                                                                    | `src/index.spec.ts`                                                          |
| Capability grants: one check per kind, the G1 fix block, the G2 warning and G3 note, the declared ∩ granted capabilities, and the boot error layout                                                                                           | `src/resolve-grants.spec.ts`                                                 |
| The registry for each environment of a generated matrix, public plugins only                                                                                                                                                                  | `src/registry-golden.spec.ts` and `src/__test__/registry-golden.public.json` |
| The built `dist` loads through `require()`                                                                                                                                                                                                    | `src/dist-loads.spec.ts`                                                     |
| The barrel order, the types file and the JSON schema: types, unknown keys, no defaults and pipes                                                                                                                                              | `src/generate.spec.ts`                                                       |
| `defineConfig` accepts typed settings and rejects a wrong type or an unknown setting. The package `typecheck` compiles it                                                                                                                     | `src/config.spec.ts`                                                         |
| The ranks keep today's sidebar order                                                                                                                                                                                                          | `src/package-keys.spec.ts`                                                   |
| The web app's frontend list follows rank, then id, and holds `webvm-terminal` in every tree                                                                                                                                                   | `apps/web/src/plugin-host/__test__/frontend-order.test.ts`                   |
| The plugin catalog table in the docs matches the keys                                                                                                                                                                                         | `apps/docs/scripts/plugin-catalog.test.mjs`                                  |
| The two example operator files at the repo root load, extend the recommended preset and hold the same config                                                                                                                                  | `src/example-files.spec.ts`                                                  |
| The first TypeScript and JSON blocks of the operator file docs are the two example files                                                                                                                                                      | `apps/docs/scripts/operator-file-examples-docs.test.mjs`                     |
| The recommended preset sets `management` to `config`                                                                                                                                                                                          | `src/hydraos-config.spec.ts`                                                 |

Internal builds add a golden for the proprietary plugins and a spec for the managed preset, in
`packages/managed-edition/src/__test__/`.
