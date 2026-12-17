# @hydrahost/plugin-webvm-terminal

A browser Linux terminal for BOSS, powered by [WebVM](https://webvm.io) / [CheerpX](https://cheerpx.io). Adds a **Linux Terminal** entry to the app sidebar that boots a full Debian VM entirely in the browser, in a popup window. The VM ships with a `hydraos` shell command that runs the Hydra OS CLI in the browser and forwards its API calls to the host, using the session of the logged-in user.

## Why a popup window

CheerpX needs `SharedArrayBuffer`, which browsers only expose to **cross-origin-isolated** documents (served with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy`). Applying those headers app-wide breaks embedded third-party iframes, so the host serves a dedicated `/webvm-terminal` document — the _only_ path carrying COOP/COEP — and the sidebar entry opens it in a popup window (its own top-level browsing context group, so isolation there never affects the main app). Clicking the sidebar entry again focuses the already-running window instead of reloading it, which would destroy the booted VM.

## What the plugin contains

- `frontend/index.ts` — the sidebar-nav contribution (`popup: true`).
- `frontend/terminal.ts` — the `TerminalWindow` component the host's `/webvm-terminal` document renders. Kept on a separate subpath so the main app bundle never pulls the terminal engine.
- `frontend/use-linux-vm.ts` — the CheerpX bootstrap: loads the CheerpX runtime from `cxrtnc.leaningtech.com`, streams a Debian disk image from `disks.webvm.io` (persisted locally in IndexedDB as an overlay), wires an xterm.js terminal, and installs the `hydraos` API transport.
- `plugin.ts` — frontend-only backend manifest (no NestJS module, no contract, no database schema); exists so the plugin participates in the enabled-plugins registry.

## Host requirements

The host must serve a cross-origin-isolated document at the path the sidebar entry points to (`/webvm-terminal`) that renders `TerminalWindow`, and its CSP must allow `https://cxrtnc.leaningtech.com` (script/connect), `wss://disks.webvm.io` and `data:` (connect), `'wasm-unsafe-eval'`, and `worker-src blob:`. `plugin.ts` declares that page in `documents`: its paths, the `webvm-terminal.html` file, the COOP and COEP headers and these CSP sources. While the plugin is enabled, the hub serves those paths with those headers and sources only, and every other response gets the CSP of the other enabled plugins. See `apps/web/webvm-terminal.html`, the `webvmTerminalHeaders` Vite plugin, and the document middleware in `apps/api/src/common/plugin-documents.ts`.

## Configuration

| Env var                                 | Required | Description                                                                                         |
| --------------------------------------- | -------- | --------------------------------------------------------------------------------------------------- |
| `HYDRAOS_PLUGIN_WEBVM_TERMINAL_ENABLED` | no       | `true` or `false`. Set to `false` to disable the plugin (hides the sidebar entry). Unset, it is on. |

The plugin takes no other settings and needs no secrets — it is frontend-only.

Manual testing steps live in [`TESTING.md`](./TESTING.md).

## Privacy / network

The terminal document loads the CheerpX runtime from Leaning Technologies' CDN and streams the disk image from `disks.webvm.io` at boot. Nothing else leaves the browser; `hydraos` CLI API calls go to the host's own API with the user's session.
