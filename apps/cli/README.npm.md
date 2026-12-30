# Hydra OS CLI

Command-line interface and MCP server for managing [Hydrahost](https://brokkr.hydrahost.com) infrastructure — baremetal devices, deployments, zone controllers, reservations, organizations, and more.

## Install

```bash
npm install -g @hydrahost/brokkr-cli
```

This puts two executables on your PATH:

- `hydraos` — the CLI (interactive TUI and one-shot commands)
- `hydraos-mcp` — an [MCP](https://modelcontextprotocol.io) server for Claude Code and other AI assistants

The older names `brokkr` and `brokkr-mcp` are installed too and still work.

The installer also auto-registers shell tab-completion for bash / zsh / fish. To opt out, install with `HYDRAOS_SKIP_POSTINSTALL=1 npm install -g @hydrahost/brokkr-cli` or run `hydraos completion uninstall` afterwards.

Requires Node.js >= 18. By default the CLI talks to the production Hydra OS API at `https://brokkr.hydrahost.com`.

### Clean uninstall / reinstall

```bash
npm uninstall -g @hydrahost/brokkr-cli
rm -rf ~/.config/hydraos ~/.config/brokkr
```

## Quick start

```bash
# Log in (interactive — email, password, 2FA if enabled)
hydraos login

# Or authenticate via API key (headless / scripting)
export HYDRAOS_API_KEY=brk_...

# Launch the interactive TUI
hydraos

# One-shot commands
hydraos dcim devices --json
hydraos deployments --json --page 1 --page-size 50
hydraos dcim devices --sort hourlyPrice:desc --page-size 1  # most expensive device
hydraos --help
```

Switch environments with `hydraos env use <name>`. See the full command reference with `hydraos docs`.

## Zone controllers

The device the platform calls a zone controller is listed and shown with `hydraos dcim zctrls`. The older spelling, `hydraos dcim bridges`, is a deprecated alias: it runs the same request, prints one deprecation line on stderr, and leaves stdout — including `--json` — byte-identical.

Upgrade the hub before you install this CLI release. `hydraos dcim zctrls`, its deprecated alias `hydraos dcim bridges`, and the MCP tools `list_zctrls` and `list_bridges` call `GET /api/v1/zctrls`. The detail command calls `GET /api/v1/zctrls/:zctrlId`. A hub older than this release serves only the `/api/v1/bridges` routes and answers `404` on the new paths.

## Ways of working

Hydra OS supports four ways of working — use whichever fits the task.

- **One-shot commands with `--json` output** — the primary, scripting-friendly path. Most humans, CI jobs, and AI agents should use this. Every list command accepts `--json`, `--page`, `--page-size`, `--sort`, `--search`, and command-specific `--filter` flags.
- **Interactive prompts** — when you run a command like `hydraos login` or `hydraos org create-api-key` without all the required values, it prompts for the missing pieces. Pass every value as a flag and the same command runs headlessly with zero prompts.
- **Interactive TUI** — run `hydraos` with no arguments to browse deployments, devices, zones, members, and more in a keyboard-navigable terminal UI. The TUI is read-only — all writes go through one-shot commands.
- **MCP server** — `hydraos-mcp` speaks the Model Context Protocol over stdio, exposing Hydra OS operations as tools for Claude Code and other agents. See [MCP server](#mcp-server-for-claude-code) below.

## Scripting

Every list and detail command supports `--json` for machine-readable output. Pipe into `jq`, `yq`, or any other tool:

```bash
hydraos dcim devices --json | jq '.data[] | select(.status == "Active")'
```

For the complete command reference including JSON output schemas, run `hydraos docs` — the full LLM-oriented reference is bundled with the binary.

## Tab completion

Completion is installed automatically when you `npm install -g @hydrahost/brokkr-cli`. To manage it manually:

```bash
hydraos completion install          # auto-detects your shell from $SHELL
hydraos completion install zsh      # or pick one explicitly (bash, zsh, fish)
hydraos completion uninstall
hydraos completion script zsh       # print the raw script for manual install
```

Restart your shell (or `source ~/.zshrc` / `source ~/.bashrc`) after installing.

## MCP server for Claude Code

Installing the CLI also installs the MCP server — they ship in the same package. Register `hydraos-mcp` to expose Hydra OS operations as tools Claude can call directly.

**Global (all projects):**

```bash
claude mcp add --scope user hydraos -- hydraos-mcp
```

**Project-scoped:**

```bash
claude mcp add --scope project hydraos -- hydraos-mcp
```

Verify registration:

```bash
claude mcp list
```

The MCP server shares auth state with the CLI. Either run `hydraos login` first, or set `HYDRAOS_API_KEY` in your shell (or in the MCP client config) before starting Claude. API-key auth is recommended for MCP — it requires no login flow and survives restarts.

## Browser / in-app terminal

You can also use Hydra OS directly from a terminal embedded in `brokkr.hydrahost.com` — no local install required. The browser terminal authenticates using your existing Hydra OS login session; no `HYDRAOS_API_KEY` or config files needed.

The in-app terminal is gated by a per-org feature flag in production. If you don't see it, ask a workspace admin to enable it for your organization.

## Configuration

CLI state lives in `~/.config/hydraos/`. On first run the CLI copies the files of an older `~/.config/brokkr/` there once and leaves the old folder in place.

- `config.json` — active environment and per-environment profiles
- `session-<env>.json` — auth session (cookie or API key) for each environment
- `org-<env>.json` — selected organization for each environment

Use `hydraos env list` to see available environments and `hydraos env use <name>` to switch. Default environments are `brokkr` (production) and `local` (your own API server on `http://localhost:3000`).

### Environment variables

| Variable                   | Effect                                                                                              |
| -------------------------- | --------------------------------------------------------------------------------------------------- |
| `HYDRAOS_API_KEY`          | Use this API key for all requests; bypasses session and config files. Ideal for CI and MCP clients. |
| `HYDRAOS_SKIP_POSTINSTALL` | Set to `1` to skip the automatic tab-completion install during `npm install -g`.                    |

The old name `BROKKR_SKIP_POSTINSTALL` still works and prints its new name.

## License

[Apache-2.0](./LICENSE)
