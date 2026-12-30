# Hydra OS CLI

Command-line interface for managing Hydra OS infrastructure. Ships as an npm package with two binaries — `hydraos` (the CLI) and `hydraos-mcp` (an MCP server for AI agents) — and also builds to an ES module that runs inside the web app's embedded browser terminal. The older names `brokkr` and `brokkr-mcp` are installed too and still work.

This README is for contributors working in the monorepo. End-user documentation lives in [`README.npm.md`](./README.npm.md) and is published to npmjs.com.

## Ways of working

| Mode                    | How you invoke it                                                                | What it's for                                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| **One-shot CLI**        | `hydraos <cmd> [flags]`, typically with `--json`                                 | The primary, scripting-friendly mode. Used by humans, CI, and agents.                                                                  |
| **Interactive prompts** | Any input command with missing values (`hydraos login`, `hydraos org invite`, …) | `@clack/prompts`-backed TTY prompts fill in missing arguments. The same commands run headlessly when you pass all values as flags.     |
| **Interactive TUI**     | `hydraos` with no arguments                                                      | Ink/React read-only navigation of deployments, devices, zones, etc. Data visualization only — all writes go through one-shot commands. |
| **MCP server**          | `hydraos-mcp` over stdio                                                         | Exposes Hydra OS operations as tools for Claude Code and other MCP clients.                                                            |
| **Browser / WebVM**     | `dist/brokkr-browser.mjs`, via `@repo/cli/browser`                               | ESM bundle the web app loads into an in-browser terminal. Runs in bridge mode using the user's Hydra OS session cookie.                |

The [`LLM_CLI_REFERENCE.md`](./LLM_CLI_REFERENCE.md) in this directory is the authoritative command reference with every flag and JSON schema. `hydraos docs` prints it from any installed build.

## Prerequisites

- Node.js >= 18
- pnpm
- The monorepo dependencies installed (`pnpm install` from the repo root)
- A running API server (local or remote) to authenticate against

## Local development

From the monorepo root:

```bash
# Run the CLI in dev mode
pnpm --filter @repo/cli dev -- <command> [args] [flags]

# Launch the interactive TUI
pnpm --filter @repo/cli dev

# Run the MCP server in dev mode (stdio transport)
pnpm --filter @repo/cli dev:mcp

# Type-check without emitting
pnpm --filter @repo/cli typecheck

# Examples
pnpm --filter @repo/cli dev -- login
pnpm --filter @repo/cli dev -- whoami
pnpm --filter @repo/cli dev -- deployments --json
```

## Building

```bash
# TypeScript compile (dist/) + browser bundle
pnpm --filter @repo/cli build

# Browser bundle only — outputs dist/brokkr-browser.mjs
pnpm --filter @repo/cli build:browser

# Full npm release build — outputs npm-package/ with both binaries and a generated package.json
pnpm --filter @repo/cli build:npm
```

After `build`, run directly:

```bash
node apps/cli/dist/index.js <command>
node apps/cli/dist/mcp/index.js    # MCP server
```

### Installing a local build as if it were from npm

When you want to test the exact path end users hit on `npm install -g`:

```bash
# Wipe any prior install and local config
npm uninstall -g @hydrahost/brokkr-cli
rm -rf ~/.config/hydraos ~/.config/brokkr

# Build, pack, and install globally from the tarball
cd apps/cli
pnpm build:npm
cd npm-package
npm pack
npm install -g ./hydrahost-brokkr-cli-*.tgz
```

This flow mirrors a real npm install — it runs `postinstall.mjs`, drops both `brokkr` and `brokkr-mcp` on your PATH, and sets `HYDRAOS_DEFAULT_ENV=brokkr` (baked in by `build-node.mjs`), so the default environment points at production. Shell tab-completion is installed automatically unless `HYDRAOS_SKIP_POSTINSTALL` is set to any non-empty value or `CI` is set.

### Publishing

```bash
pnpm --filter @repo/cli publish:npm:dry   # dry run
pnpm --filter @repo/cli publish:npm       # publish to npmjs.com
```

Both scripts re-run `build:npm` before publishing. Versioning is done manually in `package.json` (source) — `publish-prepare.mjs` copies it into the generated `npm-package/package.json`.

## Authentication

Switch environments first if needed:

```bash
hydraos env use local       # local dev (http://localhost:3000)
hydraos env use brokkr      # production (https://brokkr.hydrahost.com)
```

Then authenticate with one of:

```bash
# Email/password (interactive prompts, with 2FA if enabled)
hydraos login
hydraos org select          # pick org (skipped if only one)

# API key (one-shot)
hydraos login --api-key brk_...

# API key (prompt for the key)
hydraos login -k

# API key (environment variable, no login needed)
HYDRAOS_API_KEY=brk_... hydraos deployments --json
```

Verify with `hydraos whoami`.

### Auth resolution order

When making API requests, the CLI resolves credentials in this order:

1. `HYDRAOS_API_KEY` environment variable
2. Session file API key (`session-{env}.json`)
3. Session file cookie (`session-{env}.json`)
4. Config file API key (`config.json` environment entry)

## Environments

| Name     | API URL                             | Notes                                                                                                                                                                                                  |
| -------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `local`  | `http://localhost:3000`             | Default when running the CLI from the monorepo.                                                                                                                                                        |
| `brokkr` | `https://brokkr.hydrahost.com`      | Default when installed from npm (`HYDRAOS_DEFAULT_ENV=brokkr`).                                                                                                                                        |
| `vm`     | _(bridge mode — no direct API URL)_ | Auto-selected inside the browser bundle. Auth flows through the browser's Hydra OS session cookie rather than disk files. Toggled by `HYDRAOS_BRIDGE=1`, which `build-browser.mjs` sets at build time. |

## Configuration files

All config lives in `~/.config/hydraos/` (directory `0700`, files `0600`). On first run the CLI copies the files of an older `~/.config/brokkr/` there once and leaves the old folder in place.

| File                 | Purpose                                             |
| -------------------- | --------------------------------------------------- |
| `config.json`        | Environments, active env, persistent API keys       |
| `session-{env}.json` | Auth session (cookie or API key) for an environment |
| `org-{env}.json`     | Active organization for an environment              |

Session and org files are scoped per-environment and cleared by `hydraos logout`.

### `config.json`

```json
{
  "activeEnv": "brokkr",
  "environments": {
    "local": { "apiUrl": "http://localhost:3000" },
    "brokkr": {
      "apiUrl": "https://brokkr.hydrahost.com",
      "apiKey": "brk_yourKeyHere"
    }
  }
}
```

| Field       | Type   | Description                                                          |
| ----------- | ------ | -------------------------------------------------------------------- |
| `activeEnv` | string | Currently selected environment name                                  |
| `apiUrl`    | string | Base URL for the API server                                          |
| `apiKey`    | string | (Optional) API key for this environment. Cleared by `brokkr logout`. |

`brokkr login --api-key` saves to the session file only. `brokkr logout` clears both the session and this environment's `config.json` `apiKey`. To keep an API key across logouts, set `HYDRAOS_API_KEY`.

### Relevant environment variables

| Variable                   | Effect                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `HYDRAOS_API_KEY`          | Use this key for all requests; bypasses session and config files.                      |
| `HYDRAOS_DEFAULT_ENV`      | Sets the default active environment on first run (baked to `brokkr` for npm installs). |
| `HYDRAOS_BRIDGE`           | `1` puts the CLI in bridge mode (browser bundle).                                      |
| `HYDRAOS_SKIP_POSTINSTALL` | Any non-empty value disables the npm-install auto-completion step (so does `CI`).      |

The old `BROKKR_DEFAULT_ENV`, `BROKKR_BRIDGE` and `BROKKR_SKIP_POSTINSTALL` names still work; reading one prints a one-time notice, and the `HYDRAOS_` name wins when both are set.

## MCP server

`hydraos-mcp` is a Model Context Protocol server exposing deployments, DC management, organization, inventory, and account operations as tools. It ships in the same package as `hydraos` — installing the CLI installs the MCP server too.

Local dev:

```bash
pnpm --filter @repo/cli dev:mcp
```

Register with Claude Code (works once `hydraos-mcp` is on PATH — either via `npm install -g` or the local tarball flow above):

```bash
# Global — available in every project
claude mcp add --scope user hydraos -- hydraos-mcp

# Project-scoped
claude mcp add --scope project hydraos -- hydraos-mcp

claude mcp list
```

The MCP server shares auth state with the CLI. Either run `hydraos login` first, or set `HYDRAOS_API_KEY` in the shell or MCP client config. API-key auth is recommended — it needs no login flow and survives restarts.

Tool registrations live in `src/mcp/tools/` (`deployments.ts`, `dcim.ts`, `org.ts`, `inventory.ts`, `account.ts`) and are wired up in `src/mcp/index.ts`.

## Browser / WebVM bundle

`build:browser` produces `dist/brokkr-browser.mjs`, a single ESM bundle with every Node.js builtin replaced by browser shims (`src/shims/`). The web app loads it via the `@repo/cli/browser` subpath export and drives it through `runHydraOsCommand` in `src/browser-entry.ts`, which proxies stdout/stderr/stdin to an xterm terminal.

The browser bundle hard-sets `HYDRAOS_BRIDGE=1`, so it always runs in bridge mode: auth comes from the browser's Better Auth session cookie, and the browser transport forwards API calls as `fetch()` requests instead of going through the Node-only child-process transport.

The in-browser terminal is gated in production by a per-org feature flag — end users need the flag enabled on their org before the web terminal surfaces in the UI.

## Commands

The full reference with every flag and JSON schema lives in [`LLM_CLI_REFERENCE.md`](./LLM_CLI_REFERENCE.md) (also available at runtime via `hydraos docs`). Summary of the top-level groups:

| Group                        | Key commands                                                                                                                                                                                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Auth                         | `login`, `logout`, `whoami`                                                                                                                                                                                                        |
| Environments                 | `env list`, `env use <name>`                                                                                                                                                                                                       |
| Organizations                | `org select`, `org current`, `org members`, `org invitations`, `org api-keys`, `org webhooks`, `org settings`, plus `org invite`, `org create-api-key`, `org create-webhook`, `org update-settings`, …                             |
| Account                      | `account profile`, `account ssh-keys` (and their mutation subcommands)                                                                                                                                                             |
| Deployments                  | `deployments` (list/detail), `deployments:power`, `deployments:rescue`, `deployments:lock`, `deployments:rename`, `deployments:deprovision`, `deployments:reprovision`, `deployments:create-project`, `deployments:delete-project` |
| DC management (`dcim` group) | `dcim datacenters`, `dcim servers`, `dcim decommissioned-servers`, `dcim zctrls`, plus server mutations `dcim servers:provision`, `dcim servers:decommission`, `dcim servers:settings`, `dcim servers:listing`                     |
| Inventory                    | `inventory`, `inventory:rent`                                                                                                                                                                                                      |
| Docs                         | `docs` (prints the full LLM reference)                                                                                                                                                                                             |
| Completion                   | `completion install`, `completion uninstall`, `completion script`                                                                                                                                                                  |

Every list command accepts `--json`, `--page` and `--page-size`. Several also accept `--sort` and `--search`, and a few accept `--filters "field:op:value"`. Every detail command accepts `--json`.

### Retired command names

`hydraos dcim bridges` is now `hydraos dcim zctrls`: the platform calls that device a zone controller. The old name keeps working as an alias and prints one deprecation line to stderr. Stdout is byte-identical either way, so a script that parses `--json` needs no change. The MCP tools follow the same rule: `list_zctrls` is the canonical name and `list_bridges` stays registered with a description that starts with Deprecated.

Upgrade the hub before you install this CLI release. `hydraos dcim zctrls`, its deprecated alias `hydraos dcim bridges`, and the MCP tools `list_zctrls` and `list_bridges` call `GET /api/v1/zctrls`. The detail command calls `GET /api/v1/zctrls/:zctrlId`. A hub older than this release serves only the `/api/v1/bridges` routes and answers `404` on the new paths.

## Project structure

```
src/
  index.ts              Entry point — routes to TUI when no args, otherwise CLI
  program.ts            Commander program; help text adapts to bridge vs. local mode
  browser-entry.ts      Browser bundle entry point (exports runHydraOsCommand)
  commands/             One-shot CLI commands (auth, env, dcim, deployments, org, account, inventory, docs, completion)
  completion/           Shell completion scripts (bash/zsh/fish) + install logic + walk-tree candidate generator
  config/               Environment and session config (env.ts, store.ts)
  core/                 API client, data fetchers, shared logic
  mcp/                  MCP server entry + tool registrations
  tui/                  Interactive TUI (Ink/React) — screens, components (including error-view.tsx), router, hooks
  ui/                   CLI output helpers (tables, spinners, formatters)
  shims/                Browser shims for Node.js builtins (consumed by build-browser.mjs)

build-browser.mjs       esbuild config for the browser bundle
build-node.mjs          esbuild config for the two Node binaries
publish-prepare.mjs     Generates npm-package/package.json for publication
postinstall.mjs         npm postinstall — auto-installs tab completion
```

## Further reading

- [`LLM_CLI_REFERENCE.md`](./LLM_CLI_REFERENCE.md) — full command reference and JSON output schemas.
- [`ARCHITECTURE.md`](./ARCHITECTURE.md) — layering, the TUI/CLI split, and where each surface lives.
- [`README.npm.md`](./README.npm.md) — the end-user README published with the npm package.
