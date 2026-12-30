# Authoring Hydra OS Plugins

This guide is for developers who want to extend a self-hosted Hydra OS installation by publishing an npm package. To add a plugin package to this repository's tree, jump to [Adding a plugin package to this repo](#adding-a-plugin-package-to-this-repo).

> **Status:** The plugin system is at v0.6. Stable across seven layers: data (per-plugin Postgres schemas + boot-time migrations, or fully stateless), backend (lazy-loaded NestJS module), HTTP contracts (ts-rest + OpenAPI), configuration (Zod-validated typed settings), frontend (per-slot-typed contributions, plugin root routes with sub-paths, typed ts-rest client), the typed plugin **event bus** (`PLUGIN_EVENT_BUS` — fire-and-forget event coordination between core and plugins, backed by `HydraOsEventMap` extensible type registry), and the per-request **identity context** (`PLUGIN_REQUEST_CONTEXT` — typed access to `userId`, `email`, `organizationId`, `role`, `authType`, plus `requirePermission(resource, action)` / `requireSessionAuth()` guards). The `pnpm plugins:uninstall` CLI is implemented; broader plugin-auth surface (declarative `requiresRole` route metadata, `@Public()` SDK re-export) remains on the roadmap.

## What is a plugin

A Hydra OS plugin is a single npm package that contributes any combination of:

- A **Postgres schema** owned by the plugin (tables, indexes, functions)
- One or more **SQL migrations** applied at host boot
- A **NestJS module** that adds controllers, services, queue consumers, etc.
- A **ts-rest contract** declaring HTTP endpoints
- A **Zod `configSchema`** so the host validates and injects typed settings
- **React components** that contribute to named slots in the host UI
- A **typed ts-rest client** (`initClient(contractFragment, ...)`) that wraps the plugin's own contract for end-to-end type-safe calls from the plugin's UI

A plugin runs in the same process as the host, with full access to NestJS DI and Postgres. **Treat installing a plugin as equivalent to running someone else's code with your database credentials.** See [Trust](#trust) below.

## Architecture in one paragraph

Each plugin ships **two manifests** — a backend manifest (`plugin.ts`, the package's default export) and a frontend manifest (`plugin-frontend.ts`, exposed via the `./frontend-manifest` subpath). They never reference each other. apps/api imports only the backend manifest; apps/web imports only the frontend manifest. That isolation is what keeps apps/web's bundle free of NestJS and what makes the OSS install flow work. Both manifests spread the same `pluginManifest` constant from `manifest.ts`, which holds `id`, `version` and `operatorOnly`. Beyond that, they are fully independent.

## Package contract

Plugin authors install **`@hydrahost/plugin-sdk`** and depend on `@nestjs/common`, `@ts-rest/core`, `@ts-rest/nest`, `zod`, and (if shipping UI) `react` as peers. They do **not** depend on `@hydrahost/plugin-runtime` — that package is host-internal.

### `package.json`

```json
{
  "name": "@your-scope/hydraos-plugin-foo",
  "version": "0.1.0",
  "main": "./dist/cjs/plugin.js",
  "types": "./plugin.ts",
  "exports": {
    ".": { "types": "./plugin.ts", "require": "./dist/cjs/plugin.js", "import": "./dist/cjs/plugin.js" },
    "./frontend-manifest": { "types": "./plugin-frontend.ts", "import": "./dist/esm/plugin-frontend.js" },
    "./backend": {
      "types": "./backend/index.ts",
      "require": "./dist/cjs/backend/index.js",
      "import": "./dist/cjs/backend/index.js"
    },
    "./contract": {
      "types": "./contract.ts",
      "require": "./dist/cjs/contract.js",
      "import": "./dist/esm/contract.js"
    },
    "./frontend": { "types": "./frontend/index.ts", "import": "./dist/esm/frontend/index.js" },
    "./config": { "types": "./config.d.ts" },
    "./package.json": "./package.json"
  },
  "hydraos": {
    "id": "foo",
    "backend": ".",
    "frontend": { "kind": "bundled", "entry": "./frontend-manifest" },
    "enable": "when-configured"
  },
  "files": [
    "dist",
    "database",
    "plugin.ts",
    "plugin-frontend.ts",
    "contract.ts",
    "schemas.ts",
    "config.d.ts",
    "backend",
    "frontend"
  ],
  "scripts": { "build": "tsc --build" },
  "dependencies": {
    "zod": "^3.25.0"
  },
  "peerDependencies": {
    "@hydrahost/plugin-sdk": "^2.0.0",
    "@nestjs/common": ">=11",
    "@ts-rest/core": ">=3.51",
    "@ts-rest/nest": ">=3.51",
    "react": ">=19"
  }
}
```

The `hydraos` key is how the host finds your plugin. The host reads it from `package.json` with `readHydraosPackageMeta` from `@hydrahost/plugin-sdk`, which runs no plugin code. A key that does not parse fails boot. The `./package.json` export lets the host read the key directly. Without it, the host resolves the package entry and walks up to the nearest `package.json`.

| Field             | Required             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`              | yes                  | The plugin id: lowercase words joined by `-`, at most 56 characters, so `plugin_<id>` fits the 63-byte Postgres identifier limit. It must equal the manifest `id` and be unique among the installed packages. It also names `HYDRAOS_PLUGIN_<ID>_*`                                                                                                                                                                                                                                               |
| `backend`         | for a hub plugin     | The subpath whose default export is the backend manifest. `"."` is the package root                                                                                                                                                                                                                                                                                                                                                                                                               |
| `frontend`        | for a plugin with UI | `{ "kind": "bundled", "entry": "<subpath>" }`. The web build imports the frontend manifest from `entry`. An optional `slots` object holds `defines`, the ids `<plugin-id>/<name>` of the slots that this plugin defines, and `replaces`, the ids of the core slots that it replaces, which core must mark replaceable. Each `defines` id must start with this plugin's id followed by `/`, and another key in `slots` fails boot. See "Define a slot for other plugins" and "Replace a core slot" |
| `enable`          | no                   | The default state: `true` (the default), `false`, or `"when-configured"`, which enables the plugin when its settings schema parses                                                                                                                                                                                                                                                                                                                                                                |
| `rank`            | no                   | The sidebar position of the frontend. Lower ranks come first, and a plugin without a rank comes after the ranked ones                                                                                                                                                                                                                                                                                                                                                                             |
| `bridge`, `agent` | no                   | The subpaths of a zone controller plugin manifest and a device agent plugin. The key names are published schema fields. The zone controller and agent registries do not read them yet                                                                                                                                                                                                                                                                                                             |
| `brand`           | for a brand plugin   | `{ "name", "entry", "icons"? }`: the product name, the subpath of the `defineBrand` module, and an optional icon folder. See "Writing a brand plugin"                                                                                                                                                                                                                                                                                                                                             |

The schema is `hydraosPackageMetaSchema` in `packages/plugin-sdk/src/package-meta.ts`. A built-in example is `@hydrahost/plugin-webvm-terminal`: `{ "id": "webvm-terminal", "backend": ".", "frontend": { "kind": "bundled", "entry": "./frontend-manifest" }, "enable": true, "rank": 30 }`.

The host looks only at the dependencies of `@hydrahost/plugins-config` and at the packages that the operator file (`hydraos.config.*`) lists. A dependency needs no operator-file entry unless you want to set `enabled` or `settings` there. A package that the operator file lists must be installed and must have a `hydraos` key, or boot fails.

Plugins must compile to `dist/`. The host API loads the backend half as CommonJS from `dist/cjs` through `exports.require`. The web build loads the frontend half as ESM from `dist/esm` through `exports.import`. Source `.ts` loading via Node's `--experimental-strip-types` does **not** work for workspace plugins.

Ship the `database/migrations/` directory in the published tarball (it's loaded at runtime, not compiled).

A plugin in this repository lists a library that only its frontend imports (an icon set, a chart library, `@repo/ui`) in `devDependencies`, not in `dependencies`. The hub image installs the production dependencies of every plugin, and the web build resolves the library from the workspace install. A library that `plugin.ts`, `contract.ts`, `schemas.ts` or `backend/` imports stays in `dependencies`. A plugin that you publish keeps its frontend libraries in `dependencies`, because its users install only the tarball.

A plugin in the tree of a managed deployment that reads core models through records lists `@repo/active-record` in `peerDependencies` and in `devDependencies`, and `@repo/database` in `devDependencies`. The host supplies the package, as it does for `@nestjs/common`. In `dependencies`, or with no `@repo/database` dev dependency, pnpm resolves the package to a `file:` copy and not to a `link:`. The copy is a second record registry that the hub never fills, and the plugin does not build. A public plugin or a third-party plugin does not list the package. See "Records in a managed plugin" in `apps/docs/content/extend/events-gates-and-host-services.mdx`.

### Filesystem layout

```
your-plugin/
├── package.json
├── tsconfig.json                         # references tsconfig.backend.json and tsconfig.frontend.json
├── tsconfig.backend.json                 # CommonJS into dist/cjs: plugin.ts, contract.ts, schemas.ts, backend/
├── tsconfig.frontend.json                # ESM into dist/esm: plugin-frontend.ts, contract.ts, schemas.ts, frontend/
├── manifest.ts                           # id, version and operatorOnly, spread by both manifests
├── plugin.ts                             # backend manifest, default export
├── plugin-frontend.ts                    # frontend manifest, ./frontend-manifest subpath
├── contract.ts                           # ts-rest fragment (backend manifest and the UI client)
├── schemas.ts                            # Zod schemas (configSchema, response shapes, types)
├── config.d.ts                           # PluginSettings augmentation, ./config subpath (type-only)
├── backend/                              # NestJS module
│   ├── index.ts                          # exports the module class + default
│   ├── foo.module.ts
│   ├── foo.controller.ts
│   └── foo.service.ts
├── frontend/                             # React components
│   ├── index.ts                          # exports PluginFrontendModule (slot contributions)
│   └── foo-widget.tsx
├── database/
│   └── migrations/
│       ├── 0001_create_things.sql
│       └── 0002_add_index.sql
└── dist/                                 # built (dist/cjs and dist/esm); published to npm
```

## The two manifests

### Shared manifest — `manifest.ts`

```typescript
import { defineManifest } from '@hydrahost/plugin-sdk';

export const pluginManifest = defineManifest({
  id: 'foo', // stable lowercase identifier, equal to the hydraos id
  version: '0.1.0', // equal to the package.json version
});
```

Both manifests spread `pluginManifest`, so their `id`, `version` and `operatorOnly` cannot drift. Do not add `operatorOnly` to a new plugin: it is deprecated. Set `audience` in the frontend manifest (see "Audience of the UI"). List `manifest.ts` in `files`, and in each composite tsconfig `include` that lists `plugin.ts` or `plugin-frontend.ts`.

### Backend manifest — `plugin.ts`

```typescript
import { join } from 'path';
import { definePlugin } from '@hydrahost/plugin-sdk';

import { contractFragment } from './contract';
import { pluginManifest } from './manifest';
import { FooConfigSchema } from './schemas';

export const fooManifest = definePlugin({
  ...pluginManifest,
  schemaName: 'plugin_foo', // Postgres schema: plugin_ plus the id, with each - as _
  migrationsDir: join(__dirname, '..', '..', 'database', 'migrations'), // from dist/cjs back to the package root
  backendModule: () => import('./backend'), // lazy thunk — see below
  contract: contractFragment,
  configSchema: FooConfigSchema,
});

export default fooManifest;
```

**`backendModule` must be a lazy thunk.** A static reference (`backendModule: FooModule`) would pull the entire NestJS chain into apps/web's bundle via the manifest's import graph. The `() => import('./backend')` form keeps the backend module dynamically imported on the api side and entirely absent from the frontend bundle.

**Named export AND default export.** The host loads the default export of the subpath that `hydraos.backend` names, so the backend manifest must be that default export. The generated frontend barrel imports the frontend manifest by name instead: `<name>FrontendManifest`, where `<name>` is the package name in camelCase without its scope and without a leading `plugin-`. For `@your-scope/hydraos-plugin-foo` that name is `hydraosPluginFooFrontendManifest`, and for `@your-scope/plugin-foo` it is `fooFrontendManifest`. Export each manifest by name, then `export default`.

**`schemaName` must follow the id.** When present, it is `plugin_` plus the plugin id with each `-` changed to `_`: `foo` gives `plugin_foo`, and `hello-world` gives `plugin_hello_world`. Any other name fails boot, and the message names the plugin, the actual name, and the expected name.

**`schemaName` + `migrationsDir` are optional.** Plugins that don't own hub-side state — typically thin integration adapters where a third-party service is the source of truth (e.g. `@hydrahost/plugin-helpdesk-pylon`) — omit both fields. The host's migrator skips the plugin entirely; no Postgres schema is created. Add them later if you ever need to store local state.

### Frontend manifest — `plugin-frontend.ts`

```typescript
import { defineFrontendPlugin } from '@hydrahost/plugin-sdk';

import { pluginManifest } from './manifest';

// the name the generated barrel imports for @your-scope/hydraos-plugin-foo
export const hydraosPluginFooFrontendManifest = defineFrontendPlugin({
  ...pluginManifest, // the same id and version as the backend manifest
  frontend: () => import('./frontend'), // lazy thunk
});

export default hydraosPluginFooFrontendManifest;
```

The frontend manifest references **only** the shared `pluginManifest` constant and a React component thunk. Never NestJS, never Prisma, never anything Node-only. This file is what apps/web walks; keeping it small keeps the frontend bundle clean.

The frontend manifest has no `contract` field. Your UI builds its typed client from `contract.ts` (see "Plugin's typed ts-rest client"), so backend handler binding and frontend calls use the same object.

#### Audience of the UI

`audience` says who gets the UI of the plugin. The web host checks it before it calls `frontend`, so a viewer outside the audience downloads no code of the plugin.

| `audience`           | Who gets the UI                                                     |
| -------------------- | ------------------------------------------------------------------- |
| `'tenant'` (default) | Each viewer.                                                        |
| `'operator'`         | A viewer in the operator audience: the instance operator, or staff. |
| `'staff'`            | Staff only.                                                         |

```typescript
export const hydraosPluginFooFrontendManifest = defineFrontendPlugin({
  ...pluginManifest, // the same id and version as the backend manifest
  audience: 'staff',
  frontend: () => import('./frontend'), // lazy thunk
});
```

- `audience` is `@experimental`.
- `operatorOnly: true` is the deprecated form of `audience: 'operator'`. When a manifest sets the two fields, the stricter one applies.
- A viewer outside the audience gets the host not-found page at `/plugins/<id>`, and none of the slots, routes and public routes of the plugin.
- For a plugin with a route table, the host checks the audience again each time the viewer opens a page below `/plugins/<id>`, with facts that are at most one minute old.
- Core has no staff. Until an edition provides the staff policy, a `staff` UI loads for nobody.
- The audience is not a security boundary. The id and the version of the plugin are in the web bundle of each viewer, and each viewer can call the API of the plugin. Gate each backend route. Use `PluginOperatorGuard` for an operator route and `ctx.requireStaff()` for a staff route.

Plugin frontend code cannot import through the host aliases `@/` and `~/`. Lint and the build reject such an import.

## SQL migrations

Plain numbered SQL files. Filename pattern: `^(\d+)_([a-zA-Z0-9_-]+)\.sql$` — for example `0001_create_things.sql`. Use zero-padded prefixes so lexicographic sort matches numeric order.

```sql
-- 0001_create_things.sql
CREATE TABLE plugin_foo.things (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id   UUID NOT NULL REFERENCES public.devices(id) ON DELETE CASCADE,
  payload     JSONB NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX things_device_id_idx ON plugin_foo.things(device_id);
```

Rules:

- Always qualify your tables with the schema name. The host creates the schema before running your migrations.
- Cross-schema foreign keys into `public.*` are fine. Plugins can FK into core tables; core never FKs into plugin tables.
- Only your plugin runs SQL on its schema. No other code names the schema of your plugin, and your plugin names the schema of no other plugin. To give your data to other code, define a contract and provide it (see [Read a contract](#read-a-contract)).
- **Never edit a migration after it has been applied.** The runner verifies a sha256 checksum on every boot. A mismatch is a fatal error. To change schema, add a new `NNNN_*.sql`.
- Each `.sql` file runs in its own transaction.
- Multi-statement files are fine (separate with `;`).

**Migrations are forward-only.** There is no host-mediated rollback: the runner only ever applies forward migrations. `.down.sql` files are not a supported convention — ship only `NNNN_name.sql` files (any other name, including `.down.sql`, is rejected as an invalid filename at boot). To reverse schema, add a new forward migration. To remove a plugin's data entirely, drop its schema manually (see "Disabling and uninstalling" below).

## ts-rest contract

Plugin endpoints are first-class ts-rest routes. Use the same patterns as core, compose with `API_PREFIX` so paths match what NestJS registers:

```typescript
// contract.ts
import { API_PREFIX } from '@hydrahost/plugin-sdk';
import { initContract } from '@ts-rest/core';
import { ThingsListResponseSchema } from './schemas';

const c = initContract();

export const contractFragment = c.router(
  {
    fooListThings: {
      method: 'GET',
      path: '/plugins/foo/things', // must start with /plugins/{id}/
      responses: { 200: ThingsListResponseSchema },
      summary: 'List foo things',
      description: '…',
      metadata: { visibility: 'public' as const }, // public/internal/admin
    },
  },
  { pathPrefix: API_PREFIX }, // applies /api/v1
);
```

Path rules:

- Every route path must start with `/plugins/{your-plugin-id}/` (after `API_PREFIX` is applied). The host validates this at boot and fails fast on violations.
- Route **keys** must be unique across all enabled plugins. Convention: prefix keys with your plugin id (`fooListThings`, not `listThings`) so two community plugins can't collide.

## Backend module

Plugins are normal NestJS modules. The backend's `index.ts` exports BOTH a named class and a default for the lazy thunk to find:

```typescript
// backend/index.ts
import { FooModule } from './foo.module';

export { FooModule };
export default FooModule;
```

Inject the host's database client via `PLUGIN_PRISMA_CLIENT` and bind handlers to your contract via `@TsRestHandler`:

```typescript
// backend/foo.controller.ts
import { Controller } from '@nestjs/common';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';

import { contractFragment } from '../contract';
import { FooService } from './foo.service';

@Controller()
export class FooController {
  constructor(private readonly service: FooService) {}

  @TsRestHandler(contractFragment.fooListThings)
  listThings() {
    return tsRestHandler(contractFragment.fooListThings, async () => ({
      status: 200,
      body: await this.service.listThings(),
    }));
  }
}
```

```typescript
// backend/foo.service.ts
import { Inject, Injectable } from '@nestjs/common';
import { getPluginConfigToken, PLUGIN_PRISMA_CLIENT, PluginDb } from '@hydrahost/plugin-sdk';

import { FooConfig, ThingsListResponseSchema } from '../schemas';

const FOO_CONFIG_TOKEN = getPluginConfigToken('foo');

@Injectable()
export class FooService {
  constructor(
    @Inject(PLUGIN_PRISMA_CLIENT) private readonly db: PluginDb,
    @Inject(FOO_CONFIG_TOKEN) private readonly config: FooConfig,
  ) {}

  async listThings() {
    const rows = await this.db.$queryRawUnsafe<unknown>('SELECT * FROM plugin_foo.things ORDER BY recorded_at DESC');
    return ThingsListResponseSchema.parse(rows);
  }
}
```

`PluginDb` is a structural interface exposing `$queryRawUnsafe` and `$executeRawUnsafe`. The host's Prisma client satisfies it. If you need richer Prisma typings, declare `@prisma/client` as a peer dependency and type your injected client as `PrismaClient` directly — the host's instance is structurally compatible.

**Always validate raw query results with Zod before returning them.**

A plugin in the tree of a managed deployment can read core models through `@repo/active-record` in place of raw SQL. A public plugin or a third-party plugin uses `PLUGIN_PRISMA_CLIENT` or `PLUGIN_SCHEMA_DB`. A plugin that uses records does three things:

- Its backend manifest declares `dataAccess: 'full'`, and a config layer grants `db:full`. A plugin that depends on the package with no declaration stops the boot with the grant problem `G6`: `Plugin "<id>" depends on @repo/active-record, and its manifest does not declare dataAccess: 'full'.`
- Its `tsconfig.json` extends `@repo/typescript-config/nestjs.json`, keeps the `strictNullChecks` and `noImplicitAny` defaults of that file, and sets `declaration: false`.
- Its routes have a route policy, and each handler checks the caller before a read. An `*Unscoped` finder reads the rows of each tenant and checks no permission. See "Route policy".

See "Records in a managed plugin" in `apps/docs/content/extend/events-gates-and-host-services.mdx` for the dependency form, the compiler settings and an example record.

`@nestjs/schedule` runs a plugin `@Cron` job in every hub process. A hub with several replicas runs the job once per replica. A job that must run once per schedule takes a lock from `PLUGIN_REDIS_CLIENT` first. `setIfAbsent(key, value, ttlSeconds)` resolves `true` on one replica only, and the other replicas return without work. Do not release the lock when the run ends. Let the key expire, so that a replica whose timer fires late cannot run the same tick again. Pick a `ttlSeconds` shorter than the schedule interval, so that the next tick can take the key. A replica that stops mid-run holds the job until the key expires.

```typescript
import { PLUGIN_REDIS_CLIENT, type PluginRedisClient } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';

import { FooSweeper } from './foo-sweeper';

@Injectable()
export class FooSweepCron {
  constructor(
    @Inject(PLUGIN_REDIS_CLIENT) private readonly redis: PluginRedisClient,
    private readonly sweeper: FooSweeper,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES, { name: 'foo-sweep' })
  async sweep(): Promise<void> {
    if (!(await this.redis.setIfAbsent('cron-lock:foo-sweep', '1', 9 * 60))) return;
    await this.sweeper.run();
  }
}
```

## Configuration

Plugins that need runtime settings (API keys, webhook URLs, thresholds) declare a Zod schema on the manifest. The host parses settings at boot and injects the parsed value into the plugin's NestJS services.

```typescript
// schemas.ts
import { envDefault } from '@hydrahost/plugin-sdk';
import { z } from 'zod';

export const FooConfigSchema = z.object({
  webhookUrl: z.string().min(1).default(envDefault('FOO_WEBHOOK_URL')).describe('Where to send alerts.'),
  threshold: z.number().int().positive().default(80),
});

export type FooConfig = z.infer<typeof FooConfigSchema>;
```

Self-hosters supply settings in the `settings` of your entry in the operator file (`hydraos.config.*`) or in the `HYDRAOS_PLUGIN_<ID>_SETTINGS` variable. A setting that neither gives falls back to your schema's default, so the host's plugins-config source names no plugin and reads none of your variables. A file outside the hub's working directory is named by `HYDRAOS_CONFIG`; the targets under `fixtures/` set it when they mount a file.

Settings are type-checked before boot. In a TypeScript operator file, `defineConfig` checks each entry's `settings` against your schema's input type, so a wrong field name or a wrong type is a compile error there. A JSON operator file whose `$schema` names `packages/plugins-config/dist/hydraos.config.schema.json` gets the same check from the editor. That file is built from your `configSchema`. Boot parses the settings again in both cases.

`defineConfig` sees your types only through a type-only `./config` subpath. Add a `config.d.ts` that augments `PluginSettings` under your package name:

```typescript
// config.d.ts
import type { z } from 'zod';

import type { FooConfigSchema } from './schemas';

declare module '@hydrahost/plugin-sdk' {
  interface PluginSettings {
    '@your-scope/hydraos-plugin-foo': z.input<typeof FooConfigSchema>;
  }
}
```

Export it as `"./config": { "types": "./config.d.ts" }` and list `config.d.ts` in `files`. The plugins-config generator imports the `./config` subpath of each installed plugin, so `defineConfig` picks up your types after the next `pnpm --filter @hydrahost/plugins-config build`. A plugin without `./config` still loads, but `defineConfig` accepts any settings for it.

### Rules

- **Secrets always come from environment variables.** Read them in the schema with `.min(1).default(envDefault('FOO_KEY'))`, so a missing variable fails the parse.
- **Use `.default(...)` liberally** so a plugin can be installed with `settings: {}` and still boot.
- **No computed values in the schema.** `configSchema` is for user-supplied settings, not for derived state.
- **Validation failures abort the host boot** with a formatted error listing each Zod issue.

## The typed event bus

Use the event bus when your plugin needs to react to things happening in core (org created, member added, device failed, zone alerting) — without core having to import your plugin. Events are **fire-and-forget**: emitters don't see handler results, handlers don't block emitters.

Subscribe in `onModuleInit` or `onApplicationBootstrap`, and unsubscribe on shutdown with the functions that `on()` returns. The hub applies plugin migrations before either hook runs. The bus injects via the `PLUGIN_EVENT_BUS` token and is typed against the extensible `HydraOsEventMap` interface.

```typescript
import { Inject, Injectable, type OnModuleInit, type OnModuleDestroy, Logger } from '@nestjs/common';
import { type HydraOsEventMap, PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';

// Side-effect import: augments HydraOsEventMap locally — see below.
import './hydraos-events.types';

@Injectable()
export class FooEventSubscribers implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FooEventSubscribers.name);
  private readonly unsubscribers: Array<() => void> = [];

  constructor(@Inject(PLUGIN_EVENT_BUS) private readonly eventBus: PluginEventBus) {}

  onModuleInit(): void {
    this.unsubscribers.push(
      this.eventBus.on('organization.created', (e) => this.handleOrgCreated(e)),
      this.eventBus.on('device.failed', (e) => this.handleDeviceFailed(e)),
    );
  }

  onModuleDestroy(): void {
    for (const off of this.unsubscribers) off();
    this.unsubscribers.length = 0;
  }

  private async handleOrgCreated(event: HydraOsEventMap['organization.created']): Promise<void> {
    this.logger.log(`org "${event.id}" created — syncing external system`);
    // ... your side effect here
  }

  private async handleDeviceFailed(event: HydraOsEventMap['device.failed']): Promise<void> {
    // Throw freely — the host's bus wraps handlers in try/catch.
    // Async rejections are logged with the event name.
  }
}
```

### Declaring the events you consume

`HydraOsEventMap` lives in `@hydrahost/plugin-sdk` as an empty interface. Core declares the event types it emits via a TypeScript module augmentation in apps/api. **Plugins build in isolation** — apps/api's augmentation isn't visible at your plugin's `tsc` time — so plugins **mirror the event shapes they handle** in their own augmentation file:

```typescript
// backend/hydraos-events.types.ts
import type { OrganizationMembershipRole, TenantType } from '@hydrahost/plugin-sdk';

declare module '@hydrahost/plugin-sdk' {
  interface HydraOsEventMap {
    'organization.created': { id: string; name: string; tenantType: TenantType };
    'member.added': {
      organizationId: string;
      userId: string;
      email: string;
      firstName: string;
      lastName: string;
      role: OrganizationMembershipRole;
    };
    // ... only the events this plugin actually handles
  }
}

export {};
```

Then `import './hydraos-events.types';` in your subscriber file for the side effect.

**Type-drift risk.** Your mirror is a copy of apps/api's declaration. If core changes a payload shape, your mirror goes stale and you'll see TS errors at the next build, or runtime exceptions when the handler reads a renamed field. Pin your plugin's host-version compatibility in the README and revalidate after every Hydra OS upgrade. A future SDK release will host the canonical `HydraOsEventMap` so this mirror can go away.

**Error isolation.** The host's `HostPluginEventBus` wraps every handler with try/catch and logs unhandled rejections — one handler's failure cannot affect siblings or fail the emitting service. You still don't get a return channel; handlers are observers, not interceptors.

**v1 in-process limitation.** Today the bus is in-process (`@nestjs/event-emitter`). If admin and main apps run as separate processes, events emitted in one don't reach the other. Plugins load in the main app, so admin-emitted events currently won't trigger your handler. A future switch to Redis pub/sub would close this without changing the SDK surface.

## Request context

Use `PLUGIN_REQUEST_CONTEXT` when your plugin needs the authenticated caller's identity — typically inside HTTP handlers. Populated by the host's `UnifiedIdentityGuard`; accessors throw `UnauthorizedException` outside a request lifecycle (cron jobs, queue workers).

```typescript
import { Controller, Inject } from '@nestjs/common';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import { PLUGIN_REQUEST_CONTEXT, type PluginRequestContext } from '@hydrahost/plugin-sdk';

import { contractFragment } from '../contract';
import { FooService } from './foo.service';

@Controller()
export class FooController {
  constructor(
    private readonly service: FooService,
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly ctx: PluginRequestContext,
  ) {}

  @TsRestHandler(contractFragment.fooDoThing)
  doThing() {
    return tsRestHandler(contractFragment.fooDoThing, async () => {
      this.ctx.requirePermission('deployment', 'create'); // 403s unless the caller holds it
      // this.ctx.requireSessionAuth();                          // rejects API-key callers
      return { status: 200, body: await this.service.doThing(this.ctx.userId) };
    });
  }
}
```

Available fields: `userId`, `email`, `firstName`, `lastName`, `organizationId`, `role` (`OrganizationMembershipRole`), `isInstanceOperator`, `authType` (`'session' | 'api-key'`). The experimental fields are `requestId` (`string | null`), `isStaff`, `isOperatorAudience` and `permissions` (the `resource:action` keys of the request).

`requirePermission(resource, action)` throws `ForbiddenException` unless the caller holds that `resource:action` permission. `requireSessionAuth()` rejects API-key callers — use it for operations that should never run from automation (MFA setup, password change, etc.). `requireInstanceOperator()` accepts only the designated instance-operator org. The experimental `hasPermission(resource, action)` returns the permission check as a boolean. `requireStaff()` throws `ForbiddenException` unless the caller is staff. `buildAuditPayload(extra?)` returns the actor fields of the request with your data under `extra`. To write an audit row, inject `PLUGIN_AUDIT` (see "Audit" in `apps/docs/content/extend/events-gates-and-host-services.mdx`).

**Operator plugin endpoints** use `PluginOperatorGuard` from `@hydrahost/plugin-sdk/nest`. It calls host-backed `ctx.requireOperator({ adminOrganizationId })`:

- A caller in the operator audience always passes: a caller whose organization is the instance operator, or staff when a staff policy is bound. See "The operator audience" in `apps/docs/content/extend/events-gates-and-host-services.mdx`.
- While no staff policy is bound, a non-empty `PLUGIN_OPERATOR_ADMIN_ORG` that matches the caller's `organizationId` also passes. Empty string does not grant access.
- While a staff policy is bound, the hub ignores `PLUGIN_OPERATOR_ADMIN_ORG` and `adminOrganizationId`. Both are deprecated. Omit the token to accept the operator audience only.
- Missing request identity fails closed.

```typescript
import { getPluginConfigToken } from '@hydrahost/plugin-sdk';
import { PLUGIN_OPERATOR_ADMIN_ORG, PluginOperatorGuard } from '@hydrahost/plugin-sdk/nest';

// PluginOperatorGuard must be a provider: an unresolvable controller-scoped guard is silently skipped (gate bypass), not a boot error.
@Module({
  controllers: [OperatorFooController],
  providers: [
    PluginOperatorGuard,
    {
      provide: PLUGIN_OPERATOR_ADMIN_ORG,
      useFactory: (config: FooConfig) => config.adminOrganizationId,
      inject: [getPluginConfigToken('foo')],
    },
  ],
})
export class FooModule {}
```

**Authentication is automatic.** `UnifiedIdentityGuard` is registered as an `APP_GUARD` in the host. Every plugin route runs through it before reaching your handler. The context is populated by the time your handler executes, or `UnauthorizedException` was already thrown — you never see unauthenticated calls.

**Public routes are the rare exception.** Import `PublicRoute` from `@hydrahost/plugin-sdk/nest` to opt out of host authentication. Reserve it for routes serving anonymous visitors that touch no tenant data, and never read `PLUGIN_REQUEST_CONTEXT` from them — its accessors throw without an identity. A plugin with a route policy also lists each public route in `routePolicy.public`, see [Route policy](#route-policy).

Anonymous write endpoints must also use `PluginRateLimit` from `@hydrahost/plugin-sdk/nest`. Add `PluginRateLimitGuard` to the plugin module's providers, then declare a plugin-local policy:

```typescript
@PublicRoute()
@PluginRateLimit({ name: 'lead-submission', limit: 10, windowSeconds: 60 })
```

The host consumes the fixed window atomically in namespaced Redis, so limits hold across replicas and restarts. Requests without a resolved client IP fail closed with `429`.

**Don't reach for the host's `ContextService` directly.** Plugins distributed via npm have no path access to `apps/api/src/common/context/context.service`. The SDK token is the supported abstraction.

### Route policy

`routePolicy` in the backend manifest gives each route of the plugin an audience. For a plugin with a policy, `@PublicRoute()` alone makes no route public: the policy and the grants decide.

```typescript
// plugin.ts
export const acmeBillingManifest = definePlugin({
  ...pluginManifest,
  backendModule: () => import('./backend'),
  contract: contractFragment,
  routePolicy: {
    default: 'tenant',
    public: ['acmeBillingGetPlans', 'acmeBillingSubmitQuote'],
  },
});
```

- `default` is the audience of each route that `public` and `overrides` do not name. `default: 'tenant'` keeps the host authentication on each of them.
- `overrides` maps a route id to `tenant`, `operator` or `staff`. See [Audiences](#audiences).
- `public` lists the ids of the routes that need no session. Each id declares the capability item `route:public:<route id>`. The operator grants it like any other item, see [Grants](apps/docs/content/extend/installing-plugins.mdx#grants). A listed id with no grant stops the boot at the grant check, before the route check runs.

**Declare a policy in each plugin with a route.** The reference plugin declares `routePolicy: { default: 'tenant' }`. A plugin whose operators come from `PLUGIN_OPERATOR_ADMIN_ORG` uses the same default and keeps `PluginOperatorGuard` on the controller. A plugin with a route outside its prefix cannot declare a policy until the route moves, because R2 stops the boot. The spec `apps/api/src/plugin-host/__test__/plugin-route-policy.adopters.spec.ts` fails for a first-party plugin with a route and no policy.

**The route id** of a handler is the key of the top-level route in the manifest `contract` with the same method and path. A handler with no contract route gets `METHOD:/path` as its id, for example `GET:/api/v1/plugins/acme-billing/feed`. At boot the hub logs one `plugin route` line with the id and the audience of each route:

```text
plugin route acme-billing GET /api/v1/plugins/acme-billing/plans acmeBillingGetPlans audience=public
```

**The boot check.** After the hub loads the backend modules, it checks each enabled plugin against its own routes. A failure stops the boot and prints each problem with its code:

```text
plugin route policy failed
[R1] Plugin "acme-billing" route GET /api/v1/plugins/acme-billing/invoices/:id (InvoicesController.get) is marked public, and routePolicy.public does not list "acmeBillingGetInvoice". Fix: add "acmeBillingGetInvoice" to routePolicy.public and grant route:public:acmeBillingGetInvoice, or remove @PublicRoute().
```

| Code | Stops the boot | When                                                                                                                                                | Fix                                                                                       |
| ---- | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| R1   | yes            | A route has `@PublicRoute()`, on the handler or on its controller, and `routePolicy.public` does not list its id                                    | Add the id to `public` and grant `route:public:<route id>`, or remove `@PublicRoute()`    |
| R2   | yes            | A route is outside `/api/v1/plugins/<plugin id>`                                                                                                    | Move the route under the plugin prefix                                                    |
| R3   | yes            | `public` or `overrides` names an id that no route of the plugin has. The message lists the route ids of the plugin, or `none`                       | Use an id from that list, or remove the entry                                             |
| R4   | yes            | `public` and `overrides` name the same id                                                                                                           | Keep the id in one of the two                                                             |
| R5   | yes            | `default` or a value of `overrides` is not `tenant`, `operator` or `staff`, for example `public`. The message names the value                       | Use one of the three. Only `public` and a `route:public:<route id>` grant open a route    |
| R6   | yes            | One handler serves two or more paths, and the paths do not all get the same audience                                                                | List the id of each path of the handler in `public`, or none of them                      |
| R7   | yes            | The plugin declares a permission with `scope: 'operator'` and no `routePolicy`. The message names the key                                           | Add a `routePolicy` to the manifest                                                       |
| W1   | no             | The plugin has routes and no `routePolicy`. The hub logs a warning that starts `Plugin "<plugin id>" declares no routePolicy` and counts its routes | Declare a `routePolicy`. Until then, `@PublicRoute()` alone decides which route is public |

#### Audiences

A route has one of four audiences. `default` and `overrides` take `tenant`, `operator` or `staff`, and each other value stops the boot with R5. Only the `public` list makes a route public.

```typescript
routePolicy: {
  default: 'operator',
  public: ['acmeBillingGetPlans'],
  overrides: { acmeBillingListInvoices: 'tenant', acmeBillingExportLedger: 'staff' },
},
```

| Audience   | Who passes                                                                                                                                                                                                         | Which guard decides                         |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `public`   | Each request, with or without a session. The id is in `public`, and a layer grants its item                                                                                                                        | The identity guard: it asks for no session  |
| `tenant`   | Each caller with a valid session or API key, from any organization                                                                                                                                                 | The identity guard                          |
| `operator` | A caller in the operator audience: its organization is the instance operator, or its user is staff. Also an API key of the staff organization with the operator-scope grant, which is not in the operator audience | The identity guard, then the audience guard |
| `staff`    | A caller whose user is staff under the bound staff policy. An instance operator that is not staff fails                                                                                                            | The identity guard, then the audience guard |

Two global guards run before each plugin handler. `UnifiedIdentityGuard` runs first. It reads the route table to find the public routes, and it sets the identity of each other request. `PluginRouteAudienceGuard` runs second and applies the rule of the audience:

```mermaid
flowchart TD
  Q["request to a route of a plugin with a routePolicy"] --> P{"identity guard:<br/>the route table says public?"}
  P -- yes --> H["handler"]
  P -- no --> S{"valid session or API key?"}
  S -- no --> U["401"]
  S -- yes --> A{"audience guard:<br/>rule of the audience in AUDIENCE_RULES"}
  A -- "tenant: no rule" --> H
  A -- "operator: operator audience, or a granted key of the staff organization" --> H
  A -- "staff: caller is staff" --> H
  A -- "operator or staff: the rule fails" --> F["403"]
```

Code: `apps/api/src/plugin-host/plugin-route-policy.ts`, `apps/api/src/plugin-host/plugin-route-table.ts`, `apps/api/src/auth/unified-identity.guard.ts`, `apps/api/src/plugin-host/plugin-route-audience.guard.ts`

- The audience guard answers `403` with the message `Operator access required` or `Staff access required`. It asks the request context and holds no rule of its own. The `operator` rule reads `resolvesOperatorScope`, the value that the permissions of the caller resolved with: the operator audience, or an API key of the staff organization with the operator-scope grant. The `staff` rule reads `isStaff`, so a `staff` route never accepts such a key.
- A request that reaches an `operator` or `staff` route with no identity gets the same `403`.
- R5 keeps each other audience value out of the route table. If one does reach the table, the audience guard answers `403` with the message `Unknown route audience`.
- A route of a plugin with no `routePolicy` is not in the route table, so the audience guard passes it. Its own guards decide.
- While no staff policy is bound, no user is staff, so each `staff` route answers `403`. See "The staff policy" in `apps/docs/content/extend/events-gates-and-host-services.mdx`.
- An audience is not a permission check. Call `requirePermission(resource, action)` in the handler as before.

**The `operator` audience and `PluginOperatorGuard` differ.** The guard also accepts a caller from the organization in `PLUGIN_OPERATOR_ADMIN_ORG` while no staff policy is bound. The audience never accepts that organization. On an instance with no instance operator organization and no bound staff policy, each `operator` route answers `403`. A plugin whose operators come from `PLUGIN_OPERATOR_ADMIN_ORG` for a session keeps `tenant` for those routes and keeps `PluginOperatorGuard` on the controller. An API key of the staff organization with the operator-scope grant passes the `operator` audience, and the controller guard and the permission of the service still apply.

**An operator-scope permission needs a policy.** A plugin that declares a permission with `scope: 'operator'` and no `routePolicy` stops the boot with R7. Declare a `routePolicy`, and give each route that checks the key the `operator` or `staff` audience.

### Path aliases

`pathAliases` in the backend manifest keeps old API paths working after their routes moved into the plugin. Each entry names one old path below `/api/v1/admin/`, or at or below `/api/v1/<domain>` for an old area outside the admin root, and the route of the plugin that now serves it. The hub rewrites the path before routing, so the call reaches the route of the plugin with its method, its body and its headers, and the host authentication and the route policy of that route apply. The field is `@experimental`.

```typescript
// plugin.ts
export const acmeManifest = definePlugin({
  ...pluginManifest,
  backendModule: () => import('./backend'),
  contract: contractFragment,
  pathAliases: [
    {
      domain: 'servers',
      method: 'GET',
      from: '/api/v1/admin/servers/:id/jobs',
      to: '/api/v1/plugins/acme/servers/:id/jobs',
      since: '2026-01-01',
      endsOn: '2027-01-01',
    },
  ],
});
```

| Field    | Value                                                                                                                                                                   |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `domain` | The name of the old API area, lower-case words joined by `-`. The hit counter groups by it. Outside `/api/v1/admin/` it is the first segment of `from` below `/api/v1/` |
| `method` | One of `PATH_ALIAS_METHODS`: `GET`, `POST`, `PUT`, `PATCH` or `DELETE`. `HEAD` and `OPTIONS` get no rewrite                                                             |
| `from`   | The old path below `/api/v1/admin/` or at or below `/api/v1/<domain>`, made of literal segments and `:name` parameters                                                  |
| `to`     | The path of a route of this plugin, as its `plugin route` log line prints it, with the same parameter names                                                             |
| `since`  | `YYYY-MM-DD`, the day on which the old path became deprecated                                                                                                           |
| `endsOn` | `YYYY-MM-DD`. From 00:00 UTC of this day the hub answers 410 for the old path                                                                                           |

**Before the end day** the hub sets three headers on the response of the old path, also when the route refuses the call:

```text
Deprecation: @1767225600
Sunset: Fri, 01 Jan 2027 00:00:00 GMT
Link: </api/v1/plugins/acme/servers/42/jobs>; rel="successor-version"
```

`Deprecation` is the `since` day as a Unix time, `Sunset` is the `endsOn` day, and `Link` is the new path of this call. A character of the call that a link target cannot hold, such as `>`, `"`, `,` or `;`, is percent-encoded in the header. The rewritten path keeps it as the caller sent it.

**From the end day** the hub answers 410 before authentication and calls no handler. This answer comes before the access log, so the hub logs one line for it, `path alias gone <method> <path> from=<from pattern> ended=<end day>`, with no query string and no header value. The message names the two route patterns and no value of the call:

```json
{
  "statusCode": 410,
  "error": "Gone",
  "message": "GET /api/v1/admin/servers/:id/jobs ended on 2027-01-01. Use GET /api/v1/plugins/acme/servers/:id/jobs."
}
```

Remove an ended entry from the manifest. Until then the hub logs one warning for it at each boot.

**Matching.** The hub compares the request path with `from` segment by segment, case-sensitively, with no decoding, and it ignores one trailing slash. A request path with an empty, `.` or `..` segment fits no alias. Where two entries fit one path, the entry with a literal at the first segment where they differ wins, so `/api/v1/admin/users/search` wins over `/api/v1/admin/users/:userId`. The query string goes to the new path unchanged.

**The counter.** The hub counts each call on `hydraos.path_alias.hits` with the attributes `plugin`, `domain`, `method`, `route` (the `from` pattern) and `status` (the final status of the response). The access log and the audit records of the plugin keep the old path.

**The boot check.** The hub checks each entry against the routes that it serves: the routes of each plugin, the core contract and each route of a hub controller. A failure stops the boot and prints each problem with its code:

```text
path aliases failed the boot checks:
- [PA3] Plugin "acme" path alias GET /api/v1/admin/servers/:id/jobs -> /api/v1/plugins/acme/servers/:id/job: `to` is not the path of a route of the same plugin, below its plugin prefix, with the same method.
```

| Code | Stops the boot | When                                                                                                                                                                                                                                                                                                                      | Fix                                                                                                                        |
| ---- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| PA1  | yes            | `pathAliases` is not a list, or an entry has an unknown field, a method outside `PATH_ALIAS_METHODS`, a `domain` in another form, or a `since` or `endsOn` that is not a real day                                                                                                                                         | Write each entry with the six fields of `PluginPathAlias`                                                                  |
| PA2  | yes            | `from` is not below `/api/v1/`, is `/api/v1/admin`, is at or below `/api/v1/plugins`, starts with a `:name` parameter below `/api/v1/` outside the admin root, has a segment that is not a literal or a `:name` parameter, has a `.` or `..` segment, or names one parameter twice                                        | Use a path of literal and `:name` segments below `/api/v1/admin/` or at or below `/api/v1/<domain>`                        |
| PA3  | yes            | `to` is outside `/api/v1/plugins/<plugin id>/`, or no route of the plugin has that path with the method of the entry or with all methods                                                                                                                                                                                  | Use the path of a route of the plugin, as its `plugin route` log line has it                                               |
| PA4  | yes            | `from` and `to` do not name the same parameters, or `to` has a segment that is not a literal or a `:name` parameter                                                                                                                                                                                                       | Give `from` each parameter name of `to`, and no other                                                                      |
| PA5  | yes            | `from` fits a route that the hub serves with the same method, for example a core route below `/api/v1/admin/`. The comparison ignores letter case                                                                                                                                                                         | Remove the entry: the hub serves that path                                                                                 |
| PA6  | yes            | Two entries, of one plugin or of two, have the same method and the same pattern when the parameter names are removed                                                                                                                                                                                                      | Keep one of the two entries                                                                                                |
| PA7  | yes            | `since` is the same day as `endsOn`, or a later day                                                                                                                                                                                                                                                                       | Set `since` to the day of the move and `endsOn` to a later day                                                             |
| PA8  | yes            | The first segment of `from` below `/api/v1/admin/` is a `:name` parameter. Such an entry would take the old paths of each domain that no other entry names                                                                                                                                                                | Start `from` with the literal segment of the domain, for example `/api/v1/admin/servers/`                                  |
| PA9  | yes            | `from` is outside `/api/v1/admin/`, and its first segment below `/api/v1/` is not the `domain` of the entry                                                                                                                                                                                                               | Set `domain` to that segment, for example `offers` for `/api/v1/offers/:id`. The segment must be lower case, like `domain` |
| PAW1 | no             | Two entries of two plugins have the same method and fit one URL, for example `/api/v1/admin/devices/:id/secrets` and `/api/v1/admin/devices/dev-123/:id`. The hub logs a warning that starts `Path aliases of two plugins fit one URL` and names both plugins, both patterns and the plugin whose entry serves such a URL | Change one of the two patterns so that no URL fits both                                                                    |

**Access.** No boot rule reads the audience of the target route: the guards of the target route decide each call on the old path as they do on the new path, so an old path answers each caller that its target route accepts.

## Contracts

A contract is a role that one plugin implements and the host or another plugin reads. Core owns the ids under `hydraos/`, such as `hydraos/geocoder/v1`. A plugin defines its own contracts under its plugin id. An id has three segments, `<owner>/<name>/v<major>`, and a slot id has two, so the two never collide. Every contract export of the SDK is `@experimental` in 1.0.

### Declare a contract in `manifest.ts`

`manifest.ts` holds the contract fields, and both manifests spread it. A plugin that defines a contract also adds its implementation type to `PluginContractImplementations`, so `provides`, `provideContract` and every read type-check:

```ts
// manifest.ts
import { defineContract, defineManifest } from '@hydrahost/plugin-sdk';

export interface HelloWorldGreeter {
  greet(name: string): string;
}

declare module '@hydrahost/plugin-sdk' {
  interface PluginContractImplementations {
    'hello-world/greeter/v1': HelloWorldGreeter;
  }
}

export const pluginManifest = defineManifest({
  id: 'hello-world',
  version: '0.1.0',
  defines: [defineContract({ id: 'hello-world/greeter/v1', cardinality: 'one', runsOn: 'hub' })],
  provides: ['hello-world/greeter/v1'],
});
```

| Field      | Takes                                                           | Rule                                                                                                                              |
| ---------- | --------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `defines`  | contract definitions from `defineContract`                      | Ids under your own plugin id only. Core owns `hydraos/`.                                                                          |
| `provides` | contract ids, or `{ contract, key }` for a one-per-key contract | Your plugin becomes a candidate. The hub binds one candidate, or keeps every candidate of a `many` contract.                      |
| `requires` | contract ids                                                    | Boot fails when no provider is bound and no owner fallback runs. For a `many` contract, boot fails only when no candidate exists. |
| `optional` | contract ids                                                    | Your plugin reads them, and boot never fails on them.                                                                             |

The hub reads these fields from the backend manifest. A package whose `hydraos` key has no `backend` cannot define, provide or require a contract in SDK 1.0.

| Cardinality   | Binds                     | Definition fields                                                                                                                                                                                                                                                                                                              |
| ------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `one`         | one provider              | `fallback` names the core default that runs when no plugin holds the binding. `slots` groups web slots (see below). `presence: true` makes a contract with no implementation: only `provider()` reads it. `selection: 'explicit'` binds only through `bind`: boot fails while the contract has candidates and no `bind` entry. |
| `one-per-key` | one provider for each key | `keys` closes the key list. A key matches `^[A-Z][A-Z0-9_]*$`, such as `INFINIBAND`.                                                                                                                                                                                                                                           |
| `many`        | every candidate           | Each record stores its own choice, and `choose` reads it.                                                                                                                                                                                                                                                                      |

`runsOn: 'web'` marks a contract whose providers run only in the browser. It takes no hub implementation.

### Provide an implementation

List the class and `provideContract` in the backend module. The class keeps full dependency injection, and it reads its settings through `getPluginConfigToken(id)` as any provider does:

```ts
// backend/hello-world.module.ts
import { provideContract } from '@hydrahost/plugin-sdk';

@Module({
  controllers: [HelloWorldController],
  providers: [
    HelloWorldService,
    HelloWorldGreeterService,
    provideContract('hello-world/greeter/v1', HelloWorldGreeterService),
  ],
})
export class HelloWorldModule {}
```

`provideContract(id, Class, { key })` returns `{ provide: getContractToken(id, key), useExisting: Class }`. A keyed provider passes its key: `provideContract('hydraos/east-west-fabric/v1', UfmInfinibandProvider, { key: 'INFINIBAND' })`. The hub collects each implementation while it creates the Nest app, so a host service reads it before the hub listens. A plugin that lists a contract under `provides` without a matching `provideContract` fails boot:

```text
plugin hello-world provides "hello-world/greeter/v1", but its backend module has no provider for it. Add provideContract('hello-world/greeter/v1', <Class>) to its providers
```

A `provideContract` for an id that `provides` does not list stays inert.

### Read a contract

Inject `PLUGIN_CONTRACTS`. It reads only the ids that your manifest lists under `provides`, `requires` or `optional`:

```ts
import { PLUGIN_CONTRACTS, type PluginContracts } from '@hydrahost/plugin-sdk';

@Injectable()
export class WelcomeService {
  constructor(@Inject(PLUGIN_CONTRACTS) private readonly contracts: PluginContracts) {}

  welcome(name: string): string {
    return this.contracts.get('hello-world/greeter/v1')?.greet(name) ?? `hello, ${name}`;
  }
}
```

| Method               | Contract                       | Returns                                                                                                |
| -------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `provider(id, key?)` | `one`, `one-per-key`, presence | the plugin id that holds the binding, or `undefined`                                                   |
| `get(id, key?)`      | `one`, `one-per-key`           | the bound implementation, or `undefined` when the owner fallback runs or the contract has no candidate |
| `all(id)`            | `many`                         | every candidate with its implementation, in plugin-id order                                            |
| `choose(id, stored)` | `many`                         | `chosen`, `missing`, `required` or `off` for one stored choice                                         |

Read at call time, in a request handler or an event handler. A read in a constructor or a factory can run before the hub attaches the implementation, and then `get` throws `"<id>" is bound to <plugin>, and its implementation is not attached`. A read of an id that your manifest does not list throws, and so does a read method that does not fit the cardinality.

A contract is also the only way to read the data of another plugin. The plugin that owns a schema holds each query on it, defines a contract for the answers and provides it, as `hello-world` does for `hello-world/greeter/v1`. The reading plugin lists the id under `requires` or `optional` and calls the method. It writes no SQL that names the schema of the owner. With `optional`, `get` returns `undefined` while the owner is not enabled, so decide what your plugin does then: use an empty answer, or refuse the request.

### Grouped slots

A `one` contract can list `slots`. While a candidate does not hold the binding, the web drops its contributions to those slots and keeps every other contribution. The hub logs the drop once at boot. `GET /api/v1/plugins/enabled` sends these rows as `bindings`, without the reason and the layer. A hub event handler that belongs to the grouped role checks `contracts.provider(id) === '<your plugin id>'` first.

### How the hub binds an implementation

```mermaid
flowchart LR
  M["manifest.ts: defines, provides, requires"] --> R["plugins-config resolver: one row per contract and key"]
  O["operator file: bind, prefer"] --> R
  R --> A["main.ts: assertContractBindings before migrations"]
  R --> C["collector in each plugin module"]
  P["backend module: provideContract"] --> C
  C --> H["HostContractRegistry"]
  H --> S["PLUGIN_CONTRACTS, scoped to one plugin"]
  H --> K["host services, at call time"]
  R --> W["GET /plugins/enabled: bindings"]
  W --> G["web registry: drop grouped slots of unbound candidates"]
```

Code: `packages/plugins-config/src/resolve-contracts.ts`, `apps/api/src/plugin-host/host-contract-registry.ts`, `apps/api/src/plugin-host/contract-collector.ts`, `apps/web/src/plugin-host/contract-groups.ts`

Operators pick providers with `bind` and `prefer` (see `apps/docs/content/extend/installing-plugins.mdx`, "Contract bindings").

## Frontend slots

Plugins extend the host UI at **named extension slots**. Each slot type has its own contribution shape, declared in the SDK's `SlotContributionMap` for a core slot and in `PluginSlotContributions` for a plugin slot. Some slots take a full React component (host renders it directly); others take plain data (host renders its own primitives using the data). The slot's shape is enforced at the type level — wrong-shape contributions are a compile error at the plugin's `slots` literal, never a runtime surprise.

The core slots live in `CORE_SLOTS` from `@hydrahost/plugin-sdk`. `CORE_SLOTS` and `CORE_SLOT_REPLACEABLE` are `@experimental`, but the slot ids follow the stable `ExtensionSlot` rule in "API versioning". Each core slot has a kind, and one plugin can replace a slot whose Replaceable cell is `yes` (see "Replace a core slot" below).

A kind names the shape of a contribution. The SDK exports one contribution type for each kind, and `P` is the props type of the contributed component. The kind names, `SlotKind` and these seven types are `@experimental`:

- `nav.item`: `NavItemSlotContribution`, `{ label, to, rank?, external?, requiredPermission? }`. Data, not a component
- `page`: `PageSlotContribution<P>`, `{ label, component }`
- `block`: `BlockSlotContribution<P>`, `{ component, label? }`
- `action`: `ActionSlotContribution<P>`, `{ component }`
- `provider`: `ProviderSlotContribution<P>`, `{ component }`
- `banner`: `BannerSlotContribution<P>`, `{ component }`
- `source`: `SourceSlotContribution<Q, R>`, `{ load(query, { signal }) }`. A function, not a component

A plugin slot uses these types (see "Define a slot for other plugins"). The defining plugin renders the fills, so for a plugin slot the kind is an agreement between the defining plugin and the plugins that fill it. A core slot has its own contribution type in `SlotContributionMap`, which the Shape column shows, and the Host renders column says what the host does with each contribution. The host renders every contribution to a core `provider` slot, as it does for the other kinds.

The core slots:

| Slot                           | Kind       | Replaceable | Shape                                                                                                                     | Host renders                                                                       | Use for                                                            |
| ------------------------------ | ---------- | ----------- | ------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `dashboard-widget`             | `block`    | yes         | `{ component, label? }`                                                                                                   | the plugin's component in a dashboard card titled `label`                          | dashboard cards, custom widgets, freeform plugin UI                |
| `sidebar-nav`                  | `nav.item` | no          | `{ label, to, icon?, section?, sectionIcon?, external?, popup?, requiredPermission?, tabs?, view?, rank?, sectionRank? }` | the host's typed `<Link>` (or `<a>` if `external`/`popup`)                         | nav entries that link to plugin routes or off-platform URLs        |
| `public-navbar`                | `nav.item` | no          | `{ label, to, external? }`                                                                                                | the host's link in the public navbar                                               | links on the public pages                                          |
| `inventory-page-extras`        | `block`    | no          | `{ component }`                                                                                                           | the plugin's component after the listing grid                                      | lead-capture walls, banners, trackers on inventory pages           |
| `inventory-item-cta`           | `action`   | no          | `{ component }`                                                                                                           | the plugin's component in each listing-card footer                                 | secondary calls-to-action pre-filled with the card's specs         |
| `inventory-device-provision`   | `provider` | no          | `{ component }`                                                                                                           | primary CTA on `/_app/inventory/$deviceId`                                         | a contract-pricing wall for unknown organizations                  |
| `app-banner`                   | `banner`   | no          | `{ component }`                                                                                                           | the plugin's component above the page content                                      | account-wide notices (billing onboarding, expiring credentials)    |
| `deployment-header-actions`    | `action`   | no          | `{ component }`                                                                                                           | the plugin's component in the deployment header action row                         | inline deployment actions (open a support ticket, run a tool)      |
| `deployment-overview-cards`    | `block`    | no          | `{ component }`                                                                                                           | the plugin's component at the bottom of the overview page                          | per-deployment cards (support tickets, extra status panels)        |
| `organization-settings-extras` | `block`    | no          | `{ component }`                                                                                                           | the plugin's component at the bottom of the org settings page                      | per-organization settings cards (support channel, extra config)    |
| `app-header-actions`           | `action`   | no          | `{ component }`                                                                                                           | the plugin's component in the app header, before the notifications bell            | header controls (a status chip, a quick action)                    |
| `entity-detail-tabs`           | `page`     | no          | `{ entity, segment, label, component, requiredPermission? }`                                                              | a tab on the server page (`device`) or the zone page (`zone`), after the host tabs | per-server and per-zone views (diagnostics, notes, extra status)   |
| `app-search`                   | `source`   | no          | `{ load(query, { signal }) }`                                                                                             | the results, in groups after the pages, in the header search                       | search over a plugin's own data. The kind `source` is experimental |

```tsx
// frontend/index.ts
import { defineFrontendModule } from '@hydrahost/plugin-sdk';

import { FooPage } from './foo-page';
import { FooWidget } from './foo-widget';

export default defineFrontendModule({
  slots: {
    'dashboard-widget': [{ component: FooWidget, label: 'Foo' }],
    'sidebar-nav': [{ label: 'Foo', to: '/plugins/foo' }],
  },
  rootRoute: {
    component: FooPage,
    label: 'Foo',
    description: 'Foo plugin overview and about page',
  },
});
```

**`dashboard-widget`** — the host frames each widget in a dashboard card and shows `label`, when it is set, as the card title. Your component renders the card body inside a `PluginErrorBoundary`, so a broken plugin does not crash the host. It receives `pluginId`.

**`sidebar-nav`** — you contribute **data, not a component**. The host renders its own typed `<Link>` using your `label`/`to`. This way plugins don't need to import `@tanstack/react-router` (or any other context-bearing library) to drop a link in the nav, and SPA navigation works because the Link comes from the host's bundle. The host auto-highlights the entry when the current URL starts with your `to` path, so sub-routes keep the entry active. The optional `icon` is a tiny React component receiving `{ className }` from the host — typically an inline SVG or a one-character glyph to avoid icon-library peer deps. The sidebar rows are text only, so the host does not draw `icon` on your entry there: it shows `icon` next to your entry in the hub web app's page search (⌘K), and falls back to the puzzle icon when you omit it. To put an icon in the sidebar itself, set `sectionIcon` on an entry of a section that only plugins create.

Optional fields:

- `section?: string` — group this entry under a collapsible heading bearing this name (matches the visual style of the host's platform-nav sections). Multiple plugins targeting the same `section` are co-located under one heading. When `section` matches the title of a host section (Operations, Business, Physical Infrastructure, Networking, My Rentals or Support & Tools; case does not matter), the entry goes at the end of that host section. An entry without a `section` goes under the "Plugins" heading.
- `sectionIcon?` — the icon of a section heading that only plugins create, a component like `icon`. The first entry of such a section that sets one gives the heading its icon, and a heading that no entry gives an icon shows the host's puzzle icon. Set it on every entry of the section, because an entry the member may not see does not give its icon. A host section keeps its own icon, so the host ignores `sectionIcon` there; the operator view has no host sections, so each of its headings needs one.
- `external?: boolean` — render as `<a target="_blank" rel="noopener noreferrer">` instead of an SPA `<Link>`. The host skips active-state highlighting (the URL never matches an in-app route). Use for off-platform destinations like external portals or vendor dashboards.
- `popup?: boolean` — the host opens `to` in a popup window and never re-navigates a window that is still open, so the document's state is preserved across clicks. Use for same-origin documents that need their own top-level browsing context — e.g. the webvm-terminal plugin's terminal page. Takes precedence over `external`.
- `requiredPermission?: { resource, action }` — the host hides the entry unless the signed-in member holds this permission. It also hides the entry while the permissions load.
- `tabs?: { label, to }[]` — the list pages that this entry groups. The sidebar shows only the entry, which opens `to`, and keeps the entry active on the page of each tab. The host does not draw the tabs: each of your pages renders them itself.
- `view?: 'tenant' | 'operator'` — the nav view that lists this entry. The default is `'tenant'`. The shell shows one view at a time. The operator view holds plugin entries only, and host pages show only in the tenant view. The header shows the view switch only to an instance operator who can open at least one operator entry.
- `rank?: number` — the position of this entry inside its section, lowest first. An entry without a `rank` sorts after every ranked entry of the section, in plugin order.
- `sectionRank?: number` — the position of this entry's section among the sections of the view, lowest first. A section takes the lowest `sectionRank` of its entries, and a section with none sorts after every ranked section, in plugin order.

**Address search** is core, not a slot. A geocoder plugin provides the `hydraos/geocoder/v1` contract and implements `GeocoderProvider` in its backend module. The host asks the bound provider for suggestions and renders the search box itself. When the provider's terms require a credit, set `attribution` on the provider, and the host shows it under the suggestions.

**`inventory-page-extras`** — rendered once per inventory listing page (public and authenticated), after the listing grid. The host passes `{ category?, userEmail?, hasListings, isAuthenticated }` so contributions can adapt to the page: lead walls only for anonymous visitors, banners only when listings exist, trackers only on public pages.

**`inventory-item-cta`** — rendered inside each inventory listing card's footer, below the primary action. The host passes `{ category?, userEmail?, device }` where `device` carries the card's hardware summary (GPU/CPU/memory/storage) for pre-filling forms.

**`app-banner`** — rendered above the page content on every authenticated app route. The host passes `{ pathname, organizationId }` so a contribution can suppress itself on its own pages and key its queries per organization (the host's query cache survives organization switches). It mounts on every navigation, so back it with a cached query (long `staleTime`, no refetch on focus) and render `null` when there is nothing to show.

**`deployment-header-actions`** and **`deployment-overview-cards`** — both rendered on a single deployment's page and share the `DeploymentSlotProps` shape `{ deploymentId, organizationId, deviceName, status }` (`status` is the deployment status value, or `null`). Header contributions render inline buttons (`size="sm"`) alongside the host's Reprovision/Settings/Rescue actions; overview contributions render a `Card` (or `null`) at the bottom of the overview page, below all host cards. The host renders neither slot until an active organization is resolved, so `organizationId` is always set. Key per-deployment queries on both `organizationId` and `deploymentId`.

**`organization-settings-extras`** — rendered at the bottom of the customer organization settings page, after the host's Details card. The host passes `{ organizationId }` and renders nothing until an active organization is resolved, so `organizationId` is always set. Contributions render a `Card` (or `null`) and should key per-organization queries on `organizationId`.

### Define a slot for other plugins

In this section and in "Fill another plugin's slot" and "Replace a core slot", `defineSlot`, `BlockSlotContribution`, `PluginSlotContributions`, `useSlotContributions`, `SlotRegionProps` and the `regions` field of a frontend module are `@experimental`: a minor SDK release can change them (see "API versioning"). The `slots` field of the `hydraos` key and the slot id form `<plugin-id>/<name>` have final names.

A plugin can define its own slot, so that other plugins extend its pages. A plugin slot id has the form `<plugin-id>/<name>`. Declare it in two places: the `hydraos` key, which the host reads without running plugin code, and the SDK type map, which gives each filler a type check.

```jsonc
// package.json
"hydraos": {
  "id": "acme",
  "backend": ".",
  "frontend": { "kind": "bundled", "entry": "./frontend-manifest", "slots": { "defines": ["acme/user-tabs"] } }
}
```

```tsx
// frontend/slots.ts
import { defineSlot, type BlockSlotContribution } from '@hydrahost/plugin-sdk';

declare module '@hydrahost/plugin-sdk' {
  interface PluginSlotContributions {
    'acme/user-tabs': BlockSlotContribution<{ userId: string }>;
  }
}

export const userTabsSlot = defineSlot({ id: 'acme/user-tabs', kind: 'block', description: 'Tabs on the user page.' });
```

`defineSlot` records the id, kind and description of the slot in your code. The host does not read it: the host knows a plugin slot only from the `hydraos` key.

Render the fills with `useSlotContributions` from `@hydrahost/plugin-sdk/react`:

```tsx
import { useSlotContributions } from '@hydrahost/plugin-sdk/react';

export function UserTabs({ userId }: { userId: string }) {
  return useSlotContributions('acme/user-tabs').map(({ pluginId, contribution }) => (
    <contribution.component key={pluginId} userId={userId} />
  ));
}
```

The host accepts a contribution to `acme/user-tabs` only while `acme` is enabled. Otherwise it logs one line that names both plugins and drops the contribution. A slot that an operator-only plugin defines counts as enabled when that plugin is enabled. Every hub on SDK 1.0.0 or later reads the `slots` field of the `hydraos` key.

### Fill another plugin's slot

The filling plugin declares the same type augmentation and contributes under the same key. Two declarations of one key with different shapes do not compile together.

```tsx
// frontend/index.ts of the filling plugin
import { defineFrontendModule, type BlockSlotContribution } from '@hydrahost/plugin-sdk';

import { BillingTab } from './billing-tab';

declare module '@hydrahost/plugin-sdk' {
  interface PluginSlotContributions {
    'acme/user-tabs': BlockSlotContribution<{ userId: string }>;
  }
}

export default defineFrontendModule({
  slots: { 'acme/user-tabs': [{ component: BillingTab, label: 'Billing' }] },
});
```

### Replace a core slot

One plugin can replace a core slot whose Replaceable cell is `yes`. The replacing plugin renders the whole slot and receives the contributions of the other plugins. Core adds no content of its own.

```jsonc
"frontend": { "kind": "bundled", "entry": "./frontend-manifest", "slots": { "replaces": ["dashboard-widget"] } }
```

```tsx
import { defineFrontendModule, type SlotRegionProps } from '@hydrahost/plugin-sdk';

function DashboardRegion({ contributions }: SlotRegionProps<'dashboard-widget'>) {
  return (
    <section className="grid gap-4">
      {contributions.map(({ pluginId, contribution }) => (
        <contribution.component key={pluginId} pluginId={pluginId} />
      ))}
    </section>
  );
}

export default defineFrontendModule({ regions: { 'dashboard-widget': DashboardRegion } });
```

The hub refuses to boot when two enabled plugins replace one slot, and the error names the `HYDRAOS_PLUGIN_<ID>_ENABLED` variable of each. The web logs and drops a replacement of a slot that core does not mark, a declared replacement with no region, and a region with no declaration.

## Plugin routes

Plugins that need standalone pages contribute a `rootRoute`. A plugin with more than one page also declares a route table (see "Route table"). The plugin owns its entire URL namespace below `/plugins/<plugin-id>`.

### The root route

For a plugin with no route table, the host renders `rootRoute.component` at `/plugins/<plugin-id>` (the bare URL) AND `/plugins/<plugin-id>/<anything>`. The component receives `pluginId` and `splat`, the path below the bare URL.

```tsx
// frontend/foo-page.tsx
import type { PluginRouteProps } from '@hydrahost/plugin-sdk';
import { notFound } from '@tanstack/react-router';

export function FooPage({ splat }: PluginRouteProps) {
  // splat = '' at the bare URL
  // splat = 'about' at /plugins/foo/about
  if (splat !== '') throw notFound();
  return <Overview />;
}
```

**`throw notFound()` for each `splat` that the page does not own**, including unexpected trailing segments. A catch-all `return <Overview />` turns a mistyped or stale deep link into the wrong view with no indication that the URL was wrong. The host catches the throw and renders its own 404 page inside the app shell, the same page an unknown plugin id gets.

Do not switch on `splat` to show more than one page. Declare a route table: the host then gives each page its own route, with a loader, a pending state and an error state.

Discovery and access:

- The host's **`/plugins` index** lists every plugin with a `rootRoute`, using the `label` and `description` you provide.
- If your plugin also contributes a `sidebar-nav` entry, users can navigate from anywhere in the host.
- Direct URL access works too — anyone can paste `/plugins/foo/about` into the address bar.

The plugin component is rendered inside a `PluginErrorBoundary` so plugin render errors don't crash the host. The boundary rethrows `notFound()` instead of boxing it, so routing out of the plugin still works.

### Route table

`routes`, `defineRoutes`, the route types, `pluginPath` and the helpers of `@hydrahost/plugin-sdk/router` are `@experimental`: a minor SDK release can change them (see "API versioning").

A plugin can declare a table of nested routes beside `rootRoute`. The host runs each entry as a route of its own router below `/plugins/<plugin-id>`. An entry can have a loader, a pending state, an error state, search validation and a permission check, and a layout stays mounted while the user moves between its child routes. The examples below are the code of the reference plugin, in `packages/plugins/hello-world/frontend/`.

One module builds the helpers of the plugin and names its link targets:

```ts
// frontend/router.ts
import { createPluginLinks, createPluginRoutes } from '@hydrahost/plugin-sdk/router';

import { pluginManifest } from '../manifest';

export type HelloWorldPath = '/' | '/about' | '/topics' | '/topics/$topic';

export const { definePluginRoute, lazyPluginRoute, defineRoutes } = createPluginRoutes(pluginManifest.id);

export const { Link, useNavigate, redirect, pluginHref } = createPluginLinks<HelloWorldPath>(pluginManifest.id);
```

A page module builds its route with `definePluginRoute('/path')({...})`. The call returns a handle, and the page calls the hooks of that handle: `useParams`, `useSearch`, `useLoaderData` and `useNavigate`.

```tsx
// frontend/pages/topics.tsx
import { Outlet } from '@tanstack/react-router';

import { PageShell } from '../page-shell';
import { definePluginRoute, Link } from '../router';

export const TopicsRoute = definePluginRoute('/topics')({ component: TopicsLayout });

function TopicsLayout() {
  return (
    <PageShell current="/topics">
      {TOPICS.map((topic) => (
        <Link key={topic.id} to="/topics/$topic" params={{ topic: topic.id }}>
          {topic.title}
        </Link>
      ))}
      <Outlet />
    </PageShell>
  );
}

export const TopicsIndexRoute = definePluginRoute('/topics/')({ component: TopicsIndex });

export const TopicRoute = definePluginRoute('/topics/$topic')({ component: TopicPage });

function TopicPage() {
  const { topic: id } = TopicRoute.useParams();
  // ...
}
```

A loader reads its data before the page renders:

```tsx
// frontend/pages/overview.tsx
const greetingsQuery = queryOptions({
  queryKey: ['hello-world', 'greetings'],
  queryFn: async () => {
    const res = await pluginClient.helloWorldListGreetings();
    if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
    return res.body;
  },
});

export const Route = definePluginRoute('/')({
  loader: ({ context: { queryClient } }) => queryClient.ensureQueryData(greetingsQuery),
  component: OverviewPage,
});
```

The table lists the routes, and the frontend module exports it as `routes`:

```ts
// frontend/routes.ts
export const routes = defineRoutes([
  OverviewRoute,
  lazyPluginRoute('/about', () => import('./pages/about')),
  TopicsRoute,
  TopicsIndexRoute,
  TopicRoute,
]);

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
// HelloWorldPath must name the link targets of the table, or this line fails to compile
export const linkPathsMatchTable: Same<PluginLinkPath<typeof routes>, HelloWorldPath> = true;
```

```ts
// frontend/index.ts
export default defineFrontendModule({
  slots: {
    // ...
  },
  rootRoute: { component: OverviewPage, label: 'Hello World' },
  routes,
});
```

- **Paths.** A `path` starts with `/` and is relative to `/plugins/<plugin-id>`. The host nests the entries by path, in the way that file routes nest. A path with no trailing `/` is the layout of each longer path below it, and a path with a trailing `/` is the index of that layout. So `/topics` renders around `/topics/` and `/topics/$topic`, and `/about`, which has no longer path below it, is a plain page. A layout renders `<Outlet />` from `@tanstack/react-router` where its child route goes. A `$name` segment matches one path segment, and `useParams()` returns its value. A last segment `$` matches the rest of the path, and `useParams()` returns it as `_splat`.
- **Loaders.** `beforeLoad` and `loader` receive `{ params, context, location }`, and `context.queryClient` is the query client of the hub. The loader runs before the page renders, and `useLoaderData()` returns its result. The overview page of hello-world reads the same query with `useQuery` and not with `useLoaderData()`, because it is also the `rootRoute` component, which the host can render with no loader.
- **Search.** `validateSearch` is a plain function from the raw search object to the value that `useSearch()` returns. `useNavigate()` of the handle changes the search of its own route.
- **Lazy pages.** `lazyPluginRoute(path, load, eager)` declares a route whose page module loads on the first match. The module exports its route as `Route`, and the web build puts it into a chunk of its own. The optional `eager` argument holds `staticData` and `requiredPermission`, which the host needs before the chunk loads.
- **Permissions.** The host checks `requiredPermission` in `beforeLoad`, before the chunk of a lazy page loads and before the loader runs. A member who does not hold the permission sees an access-denied card, and no code of that entry runs.
- **Pending, error and not found.** An entry can set `pendingComponent`, `errorComponent` and `notFoundComponent`. Without them the host shows its boot screen, its route error page and its not-found page. A path below `/plugins/<plugin-id>` that no entry matches shows the host not-found page.
- **Links.** `createPluginLinks<HelloWorldPath>(id)` returns `Link`, `useNavigate`, `redirect` and `pluginHref`. `to` takes a path of the union, so a target that the table does not declare is a type error, and `params` is required exactly when the path has a `$` segment. A link names an index by the path of its layout: `/topics`, not `/topics/`. `pluginHref` returns the absolute href of a path below a declared target, and the `sidebar-nav` entries of `hello-world` build their `to` with it. The union is written by hand, because the pages that build the table import `Link` from the module that declares it. The `linkPathsMatchTable` line fails to compile when the union and the table differ.
- **`rootRoute` stays.** A module with `routes` also declares `rootRoute`. The `/plugins` index reads its `label` and `description`, and the host renders its component when it cannot mount the table. The host logs and ignores a table without a `rootRoute`.
- **Beside `publicRoutes`.** A module can hold `publicRoutes` beside `rootRoute` and `routes`. Its mount root `/plugins/<plugin-id>` then goes to its first public path with the search string, for each viewer, so its authenticated pages live at deeper paths. Such a table cannot declare `/`: that is a bad table. Without a table, the host renders the `rootRoute` component at each deeper path.
- **A bad table.** A path with no leading `/`, a path with a `.` or `..` segment, or two entries with one path: the host logs one error and mounts no route of that plugin. The plugin then has its `rootRoute` only.

The helpers need one copy of the router. The built SDK is CommonJS, so a consumer that loads `@hydrahost/plugin-sdk/router` from its `dist` loads a second copy of `@tanstack/react-router`, and the hooks fail with "useRouter must be used inside a RouterProvider". The hub web build therefore resolves `@hydrahost/plugin-sdk/router` to the SDK source through an alias in `apps/web/vite.config.ts`. A plugin in this repo that renders its pages in a test needs the same alias in its own vitest config. `packages/plugins/hello-world/vitest.config.ts` has it, and this is its line. The path is relative to the root of a plugin in `packages/plugins/`:

```ts
'@hydrahost/plugin-sdk/router': resolve(__dirname, '../../plugin-sdk/src/router.ts'),
```

### Internal navigation

Plugins navigate with the host router. `@tanstack/react-router` is a shared singleton: the web build dedupes it through `REACT_SINGLETON_DEDUPE` (`packages/vite-config/src/dedupe.ts`) and `BROWSER_SHARED_PACKAGES` (`packages/plugins-config/src/shared.ts`). A plugin's `<Link>`, `useNavigate` and `useLocation` therefore read the host's `RouterProvider`. Declare the router as a peer dependency with `"@tanstack/react-router": "^1"`, and do not bundle a copy.

A plugin with a route table links to its own pages with the `Link`, `useNavigate` and `redirect` of `createPluginLinks` (see "Route table"). Code with no such helper builds the URL with `pluginPath` from `@hydrahost/plugin-sdk`. `pluginPath('foo', 'detail/$id', { id })` returns `/plugins/foo/detail/<id>`. Each `$name` value must be one non-empty path segment. `pluginPath` encodes the value, and it throws for an empty value or a value that holds `/`. The SDK has no route references for the pages of another plugin.

For sidebar nav, contribute data, not a component. The host renders the link (see `sidebar-nav` above).

## How the host wires a plugin UI

### From a slot contribution to a mount

```mermaid
flowchart TD
  hub["GET /plugins/enabled<br/>pluginIds, frontendKinds, plugins[]"] --> gate{"frontend kind set, operator gate passed,<br/>bundled version equals the hub version?"}
  barrel["generated frontend barrel<br/>frontendManifests, frontendSlotKeys"] --> gate
  gate -- "no" --> skip["frontend not loaded<br/>a version skew logs one warning"]
  gate -- "yes" --> load["load the frontend module<br/>slots, regions, rootRoute, routes"]
  barrel -.->|"defines, replaces"| rule
  load --> rule{"core slot id, or a plugin-id/name id<br/>that an enabled plugin defines?"}
  rule -- "no" --> drop["console.warn, contribution dropped"]
  rule -- "yes" --> slots["PluginRegistry.slots"]
  load --> regions{"key replaces the slot, core marks it replaceable,<br/>module exports a region, no earlier replacer?"}
  regions -- "no" --> dropRegion["console.warn, replacement dropped"]
  regions -- "yes" --> regionMap["PluginRegistry.regions"]
  slots --> mount["PluginSlot name=..."]
  regionMap --> mount
  mount --> which{"region registered for the slot?<br/>public-navbar renders host links before this check"}
  which -- "yes" --> regionRenderer["RegionRenderer<br/>the replacing plugin renders the slot"]
  which -- "no" --> componentRenderer["ComponentSlotRenderer<br/>one error boundary per contribution"]
  slots --> hook["useSlotContributions(slot)<br/>in the plugin that defines the slot"]
```

Code: `apps/web/src/plugin-host/registry.ts` (`loadPluginRegistry`, `slotDropReason`, `registerRegions`), `apps/web/src/plugin-host/plugin-slot.tsx` (`PluginSlot`), `apps/web/src/plugin-host/plugin-registry-provider.tsx` (`slotContributionsReader`), `packages/plugins-config/src/generate.ts` (`frontendSlotKeys`), `packages/plugin-sdk/src/package-meta.ts` (`hydraosFrontendSlotsSchema`)

### From a URL to a plugin page

```mermaid
flowchart TD
  load["the plugin registry loads the UI of each plugin whose audience holds the viewer<br/>onRegistry runs before the router matches a location"] --> table{"plugin has a route table?"}
  table -- "no" --> none["no mount for that plugin"]
  table -- "yes" --> compile{"compilePluginRoutes<br/>each path valid and declared once?"}
  compile -- "no" --> bad["console.error<br/>no route of that plugin"]
  compile -- "yes" --> mount["mountPluginRouteTables<br/>one mount route plugins/:id for each plugin, below /_app"]
  mount --> match
  none --> match
  url["/plugins/:pluginId/..."] --> match{"router match<br/>a static mount outranks the $pluginId splat route"}
  match -- "mount" --> aud{"viewer in the audience?<br/>checked in beforeLoad of the mount route"}
  aud -- "no" --> nf
  aud -- "yes" --> entry{"entry for the path?"}
  entry -- "no" --> nf["host not-found page"]
  entry -- "yes" --> perm{"requiredPermission held?<br/>checked in beforeLoad"}
  perm -- "no" --> denied["AccessDeniedCard"]
  perm -- "yes" --> lazy["a lazy entry loads its page module"]
  lazy --> loader["beforeLoad, then loader"]
  loader --> page["route component<br/>inside the layouts above it"]
  match -- "splat route" --> pub{"public route redirect<br/>for this app mount?"}
  pub -- "yes" --> redirect["window.location.replace"]
  pub -- "no" --> known{"route entry for pluginId?"}
  known -- "no" --> nf2["notFound()"]
  known -- "yes" --> root["rootRoute.component<br/>pluginId, splat"]
```

Code: `apps/web/src/plugin-host/compile-plugin-routes.tsx` (`compilePluginRoutes`), `apps/web/src/plugin-host/mount-plugin-routes.ts` (`mountPluginRouteTables`, `pluginRouteAccess`, `pluginAudienceAccess`), `apps/web/src/plugin-host/plugin-audience.ts` (`effectiveAudience`, `audienceAllows`), `apps/web/src/plugin-host/plugin-registry-provider.tsx` (`onRegistry`), `apps/web/src/plugin-host/plugin-route-dispatcher.tsx` (`PluginRouteDispatcher`), `packages/plugin-sdk/src/plugin-route.ts` (`PluginRouteDef`, `defineRoutes`), `packages/plugin-sdk/src/router.ts` (`createPluginRoutes`, `createPluginLinks`)

The host compiles the table of each plugin into routes of its own router and mounts them when the plugin registry is ready, before the router matches a location. So a deep link to a nested or lazy page renders that page on the first load. When the signed-in identity changes, the host removes each plugin mount, and it mounts the tables of the new registry when that registry is ready.

The mount calls three members of the router that the TanStack Router docs do not list: `setRoutes`, `buildRouteTree` and `resolvePathCache`. The route hot reload of the router calls the same three. `apps/web/src/plugin-host/__test__/mount-plugin-routes.hub-tree.test.tsx` pins them on the generated route tree of the hub, so a router release that changes them fails that test. A router build with no `setRoutes` or no `buildRouteTree` gives one `console.error` at run time, and each plugin then has its `rootRoute` only.

The web loads a bundled plugin UI only when its version equals the version that the hub lists for it. During a rolling deploy, a page that loaded before the deploy skips a plugin UI with another version and logs one warning; a reload loads it.

## Plugin's typed ts-rest client

Build a typed ts-rest client from your own contract and use it with plain React state. This is deliberately the simplest pattern — no React Query coupling, no provider context required beyond what every React app has.

```tsx
// frontend/foo-widget.tsx
import { useEffect, useState } from 'react';
import { initClient } from '@ts-rest/core';

import { contractFragment } from '../contract';

const client = initClient(contractFragment, { baseUrl: '', baseHeaders: {} });

type Thing = { id?: string; name?: string };

export function FooWidget({ pluginId }: { pluginId: string }) {
  const [things, setThings] = useState<Thing[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    client
      .fooListThings()
      .then((res) => {
        if (cancelled) return;
        if (res.status === 200) setThings(res.body);
        else setError(`HTTP ${res.status}`);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // …render things, error, loading state…
}
```

The returned `data` from `client.<route>()` is a discriminated union `{ status: 200; body: ... } | { status: 4xx | 5xx; body: ... }` derived from your contract's `responses` map. Status-narrow with `if (res.status === 200)` and the body type is precise — same type safety React Query's `useQuery` would give, with none of the context coupling.

### Why not `initTsrReactQuery` / React Query?

The first version of this guide recommended `initTsrReactQuery(contractFragment, ...).fooListThings.useQuery({...})`. It looked elegant but is fragile across hosts:

- `tsr.useQuery` reads from a **tsr-instance-specific** React context that's provided by `tsr.ReactQueryProvider`. The host can't wrap every plugin contribution in every plugin's own provider, so this context is typically missing in plugin components.
- React Query's `useQueryClient` also has to find a `QueryClientProvider` in scope. That works in principle, but only if the host's `@tanstack/react-query` module instance is the **same** instance the plugin's chunk bundled. Plugin chunks loaded via dynamic import often get their own copy unless the host's Vite config has `manualChunks` configured to share React Query — which plugin authors can't control.

Plain `initClient + useEffect` works regardless of host module-bundling, doesn't require host-side `dedupe`/`manualChunks` configuration, and adds no peer-dep surface for plugin authors. Plugins that genuinely need React Query caching can opt in **if** they're willing to require that the host configures shared chunks for it — but that's an advanced opt-in, not the default.

## Adding a plugin package to this repo

A plugin package in this repository's tree, for example under `packages/plugins/`, becomes a dependency of the **shared plugins-config workspace package**. The host then finds it through its `hydraos` key, and no host source file changes. The command edits the tracked `package.json` of `@hydrahost/plugins-config` and the lockfile, so it is a change to this repository and not the install route for a community plugin. The operator file sets `enabled` or `settings` when the defaults are not enough. See `apps/docs/content/extend/installing-plugins.mdx` for how the hub finds the file, presets, and environment overrides.

```bash
# 1. Add the workspace package as a dependency of plugins-config
pnpm --filter @hydrahost/plugins-config add @your-scope/hydraos-plugin-foo@workspace:*

# 2. Optional: list it in the operator file at the repo root, hydraos.config.ts or hydraos.config.json,
#    to set enabled or settings. webhookUrl needs no entry: its schema default reads FOO_WEBHOOK_URL.
#    A plugin that declares a gate, a CSP source or dataAccess: 'full' also needs a grants entry under
#    its plugin id. hydraos.config.example.ts and hydraos.config.example.json at the repo root show one.

# hydraos.config.ts imports the plugins-config source by relative path, so it needs no build and no dependency:
#   import { defineConfig } from './packages/plugins-config/src/config.ts';
#   export default defineConfig({
#     plugins: [{ package: '@your-scope/hydraos-plugin-foo', settings: { threshold: 90 } }],
#   });

# hydraos.config.json:
#   { "plugins": [{ "package": "@your-scope/hydraos-plugin-foo", "settings": { "threshold": 90 } }] }

# 3. Rebuild + restart
pnpm --filter @hydrahost/plugins-config build
pnpm --filter api build
pnpm dev:main
```

A community plugin does not use this route. It installs into the operator root, outside the tracked files of this repository. See "Community plugins in the operator root" in `apps/docs/content/extend/installing-plugins.mdx`.

Disabling without removing data: set `enabled: false` on the plugin's entry in the operator file. The plugin's Postgres schema and rows are preserved; re-enabling resumes migrations from the last applied row.

Uninstalling: run `pnpm plugins:uninstall <id>` with the hub's environment and operator file. After a confirmation, it drops the plugin's Postgres schema and clears its rows from `_brokkr_plugin_migrations`. Then it prints the manual follow-up steps, which include removing the plugin's entry from the operator file if it has one and removing the package: `pnpm --filter @hydrahost/plugins-config remove <package>` for a plugin in this repository, or `pnpm --dir <operator root> remove <package>` for a community plugin. Pass `--dry-run` to see the SQL first, or `--keep-data` to keep the schema and its rows.

The script refuses four cases before it runs any SQL:

- A final schema name that does not match `^plugin_[a-z0-9_]+$`, also when `--schema-name` gives it.
- A plugin for which the registry gives no schema name, unless you pass `--schema-name=<name>`. The script never guesses the name.
- A plugin that the registry reports as enabled, unless you pass `--force`. Do the steps in this order: disable the plugin or `pnpm remove` its package, deploy, then run the purge again. After a `pnpm remove`, pass `--schema-name=<name>`.
- Any purge when the script cannot read the registry, unless you pass `--force`. Without the registry, it cannot check whether the plugin is enabled.

## Writing a brand plugin

A brand plugin sets the product name, wordmark, mark and ASCII art of the web app. It has no backend, no frontend manifest and no migrations. With no brand plugin enabled, the web app shows Hydra OS. Two enabled brand plugins fail the build.

The web app reads the brand when it is **built**, so the first paint already shows it. Enabling, disabling or changing a brand needs a rebuild of the web app.

```json
{
  "name": "@your-scope/brand-acme",
  "version": "0.1.0",
  "type": "module",
  "exports": {
    "./brand": { "types": "./brand.tsx", "default": "./dist/brand.js" },
    "./package.json": "./package.json"
  },
  "hydraos": {
    "id": "brand-acme",
    "enable": false,
    "brand": { "name": "Acme Cloud", "entry": "./brand", "icons": "./icons" }
  },
  "files": ["dist", "brand.tsx", "icons"],
  "peerDependencies": {
    "@hydrahost/plugin-sdk": "^2.0.0",
    "react": ">=19"
  }
}
```

```tsx
// brand.tsx
import { defineBrand } from '@hydrahost/plugin-sdk';

export default defineBrand({
  Logo: (props) => (
    <svg viewBox="0 0 600 120" fill="currentColor" {...props}>
      {/* wordmark paths */}
    </svg>
  ),
  LogoMark: (props) => (
    <svg viewBox="0 0 120 120" fill="currentColor" {...props}>
      {/* mark paths */}
    </svg>
  ),
  ascii: ['ACME CLOUD'],
});
```

- `Logo` is the full wordmark and `LogoMark` the square mark. Both color themselves with `currentColor` and pass `className` through, because the host sizes and colors them.
- `ascii` lists one or more ASCII variants for the retro style. The web app picks one at random.
- The brand entry must resolve under the `default` condition. The host does not read `import` for it.
- `icons` is optional. The folder holds `favicon.ico`, `favicon-32x32.png`, `apple-touch-icon.png`, `icon-192x192.png` and `icon-512x512.png`. Without it, the web app keeps the core Hydra icons.
- A hub whose SDK predates the `brand` field rejects the key, so ship a brand plugin only where the hub runs an SDK release that includes it (the SDK changelog names it).

Install and enable it like any other plugin (see `apps/docs/content/extend/installing-plugins.mdx`). Keep `"enable": false` in the package, so the brand shows only where an operator turns it on.

## Trust

There is no sandbox. A plugin's code:

- Can query any data in your database (including other plugins' schemas and `public`)
- Can read any environment variable, including secrets
- Can make outbound network requests
- Runs with the same privileges as the host process

This is the same trust model as a Rails engine, a WordPress plugin, or a Vite plugin. Mitigations:

- Audit plugin source before installing
- Pin specific versions in `package.json` — never use `^` for untrusted plugins
- For sensitive deployments, maintain a private fork of any third-party plugin
- Prefer plugins you can read end-to-end in an evening over ones you can't

If you publish a plugin, document what data it reads, what it writes, and what network destinations it contacts.

## API versioning

`@hydrahost/plugin-sdk` follows semver from `1.0.0`. The fields and patterns documented above are stable within a major version:

- Adding optional manifest fields is non-breaking and ships in a minor release
- Removing or repurposing fields is breaking and ships only in a major release
- From SDK 1.0, a minor release marks a surface deprecated, and only a later major release removes it. This covers the SDK surface only, not operator-facing names such as environment variables
- Exports tagged `@experimental` are the exception: a minor release can change or remove them, and the SDK changelog lists each such change under Experimental. The SDK README lists these exports
- UI slots are never removed or renamed in a minor release. A minor release can add slots, so the `ExtensionSlot` union can gain members
- The hub's copy of `@nestjs/axios`, `@nestjs/microservices`, `@nestjs/serve-static`, `@nestjs/swagger` and `@nestjs/throttler` is deprecated. The hub no longer uses these packages and ships them only for the plugins of an operator root, until a later major release removes them. Call `fetch` in place of `HttpService`, and throw an `HttpException` with status 429 in place of `ThrottlerException`
- The `zod` `^3` peer, the `@ts-rest/core` peer with the hub's copy of the `@ts-rest/*` packages, and `.default(envDefault(...))` in a settings schema are deprecated since SDK 1.6.0. SDK 2.0.0 removes them: it needs Zod 4, a plugin builds its contract with `@hydrahost/contract`, and a computed settings default is `.prefault(envDefault(...))`. The SDK changelog lists the steps
- The SDK's root entry point names types from `@nestjs/common` and `react`. A plugin that type-checks with `skipLibCheck: false` needs `@nestjs/common`, `react` and `@types/react` installed
- The runtime (`@hydrahost/plugin-runtime`) is host-internal; its API may change without notice

Declare the SDK as a peer dependency with a caret range (`"@hydrahost/plugin-sdk": "^2.0.0"`), not as a dependency, so the host's copy is the one your plugin uses.

## Worked example

The reference plugin is `@hydrahost/plugin-hello-world` at `packages/plugins/hello-world/` in this repo. Read it end-to-end (~200 lines of code across the two manifests, contract, schemas, backend, and frontend) to see the full pattern. It intentionally exercises every layer: schema + migration, contract + handler, configSchema + typed settings, slot contributions (dashboard widget + sidebar nav), a route table with a loader, a lazy page and a nested layout, and typed ts-rest client.

## Module-duplication caveat for plugin UI

A library that depends on React **context** (a query client, a state library) is fragile across the plugin/host boundary when the plugin's chunk and the host's main bundle resolve it to different module instances. Symptoms include "No QueryClient set", "warning is not a function", and similar context-not-found errors. The host router, the host query client and the `useSlotContributions` hook of `@hydrahost/plugin-sdk/react` are the exceptions. The router is a shared singleton (see "Internal navigation"), and `@tanstack/react-query` is in the same two dedupe lists. The SDK is one too when the plugin declares it as a peer dependency: the web build dedupes it and prebundles `@hydrahost/plugin-sdk/react`, so the hook reads the host's slot context.

**Plugin authors: keep other context libraries out.** A slot component fetches with `useState + useEffect + initClient`. A page of a route table can read through the host query client: its loader gets the client as `context.queryClient`, and `useQuery` reads the same cache (see "Route table"). Declare `@tanstack/react-query` as a peer dependency for that, and do not bundle a copy. Do not import `react-redux`, Zustand, or any other context-bearing library other than `@tanstack/react-router`, `@tanstack/react-query` and `@hydrahost/plugin-sdk/react` in plugin code.

**SDK-typed slots that need context** (e.g. `sidebar-nav`) are designed as data contributions — the plugin contributes plain values, the host renders the actual component using its own context-bound primitives. Use those slot types instead of trying to render context-dependent components yourself.

**If you absolutely need a context library** in a plugin widget, document it: state which library, which version, and that the host's Vite config must include it in both `resolve.dedupe` and `optimizeDeps.include`. Expect host installers to push back; it's a real operational burden.

## Publishing checklist

Before `npm publish`:

- [ ] `package.json` has a `hydraos` key whose `id` equals the manifest `id`, and `exports` includes `"./package.json"`
- [ ] `package.json` `files` array includes `dist`, `database`, both manifest sources, contract/schemas, `config.d.ts`, and `backend`/`frontend` directories
- [ ] The backend manifest is the default export of the `hydraos.backend` subpath, and the frontend manifest is exported as `<name>FrontendManifest` (see "The two manifests")
- [ ] `peerDependencies` declared for `@nestjs/common`, `@ts-rest/core`, `@ts-rest/nest` (backend), `react` (if shipping UI), and `@tanstack/react-router` as `^1` (if your UI imports the router). Add `@tanstack/react-query` only when a page of your route table reads through the host query client. Do NOT add `@ts-rest/react-query` unless your widget actually opts in to it (and you document the host-side dedupe requirement).
- [ ] `@hydrahost/plugin-sdk` listed under `peerDependencies` with a caret range (`^2.0.0`)
- [ ] `backendModule` is a lazy thunk (`() => import('./backend')`), not a static class reference
- [ ] All ts-rest route paths start with `/plugins/{id}/`
- [ ] All ts-rest route keys prefixed with the plugin id
- [ ] `sidebar-nav` entries' `to` paths point at routes that exist (typically `/plugins/{id}` or a sub-path)
- [ ] A `rootRoute` component with no route table renders the empty `splat` and throws `notFound()` for each `splat` that it does not own
- [ ] A plugin with more than one page declares a route table, and its link path union matches the table (the `linkPathsMatchTable` check)
- [ ] `dist/` builds clean with `tsc` (no `dist/` committed to git, but it must be in the published tarball — `npm pack --dry-run` to inspect)
- [ ] At least one migration tested end-to-end against a real Postgres
- [ ] README documents what the plugin reads, writes, and contacts
