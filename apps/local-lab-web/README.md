# local-lab-web — the control-center web cockpit

The Vite + React SPA for the **local-dev control center** — the cockpit that drives the local devenv stack and the simulated fleet (`apps/local-sim`): power/console the VMs, run the lifecycle tests, review results, inspect status, and trigger stack ops. It talks to the control-center API (`apps/local-lab`, the `lab` process) over a typed ts-rest client. Like the rest of `apps/local-*`, it is **local dev tooling, not shipped product** — it comes up alongside the stack under `task up` (the `lab-web` devenv process), not separately.

> This is the UI. For the API it calls see `../local-lab/README.md`; for the engine see `../local-sim/README.md`. For the full bring-up see the repo-root `README.md`.

## Running it

Normally `task up` starts it as the `lab-web` devenv process. To run it standalone (against a running `lab` API):

```bash
pnpm --filter local-lab-web dev    # vite
```

- **Default port**: `5175` (override `LAB_WEB_PORT`, or `PORT`; the devenv stack sets it from `modules/ports.nix`). `strictPort` is on — it won't silently drift to the next free port.
- **Bind host**: loopback (`127.0.0.1`) by default — set `HOST=0.0.0.0` to expose. It deliberately never defaults to all-interfaces, because the proxied `/api` control surface is destructive (see below).

## Routes

Grouped the way the nav rail groups them. `SECTIONS` in `src/components/app-sidebar.tsx` is the authority, and `src/lib/doc-coverage.spec.tsx` fails when this table drifts from it.

| Group             | Route              | What it does                                                            |
| ----------------- | ------------------ | ----------------------------------------------------------------------- |
| **Environment**   | `/`                | Overview — bring-up pipeline, init progress, stacks, fleet, recent runs |
|                   | `/stack`           | Process supervision, stack ops, seed, live logs                         |
|                   | `/datastore`       | Postgres, Redis, Thanos and BullMQ queue explorers (tab in the URL)     |
|                   | `/hub`             | Read-only hub views: lifecycle jobs, webhooks, device tokens            |
|                   | `/storage`         | Artifacts the bridge serves, with verify / resync / wipe                |
|                   | `/fleet`           | Per-VM power and serial console                                         |
|                   | `/layers`          | The OS-layer release manifest, its graph, and the layer cache           |
|                   | `/ufm`             | Simulated UFM: partitions and members, request log, fault toggles       |
| **Testing**       | `/testing`         | Scenarios — pick one and launch a run                                   |
|                   | `/results`         | Finished runs: step tree, timings, attachments                          |
| **Configuration** | `/config`          | Summary — what this stack changed, and where each override came from    |
|                   | `/config/stack`    | Stack knobs: hub and bridge env, identity, ports, this checkout's slot  |
|                   | `/config/fleet`    | Fleet nodes — per-node hardware, the networks, and the mode             |
|                   | `/config/zones`    | Zones & topology — the declared zones, and the live fleet graph         |
|                   | `/config/advanced` | Advanced — behavioural forks, zone crypto, and the inert knobs          |
| **Reference**     | `/docs`            | The lab API reference                                                   |
|                   | `/audit`           | Every mutation performed and every one refused                          |
|                   | `/getting-started` | Out to the self-hosting guide in the hub docs                           |
|                   | `/wiki`            | The glossary index                                                      |
|                   | `/wiki/$slug`      | A single wiki entry                                                     |

`/settings` is a redirect shim to `/config/stack`, kept for old bookmarks. It is not in the nav.

Three guided decks live in `src/lib/tour-steps.ts`: an orientation tour of the cockpit, a **Guided Deploy** that drives the real controls, and an operations walkthrough started from the wiki. A step targets a `data-tour` anchor or an `id`, and a step that names a tab carries it in `search`. `src/lib/tour-anchors.spec.tsx` resolves every selector and route against the app, so a step cannot outlive the element it points at.

## Applying fleet changes

A fleet change takes two steps: save, then apply.

1. Edit `/config/fleet` and click **Save config**. Before you save, **Preview apply cost** asks the engine planner what the draft costs. The preview changes nothing, and it does not classify bare-metal roster or BMC-default edits.
2. Apply from the **fleet row** in the apply panel at the top of every `/config` page. This row is the only fleet apply on `/config`. Saved `fleet.network.*` and node-count paths fold into it, because one fleet apply clears them too.

The row label comes from the live apply plan: `Apply`, `Apply (full rebuild)`, or `Apply (wipes <node>'s disk)`. When the plan is not loaded, the label comes from the severity. A destructive apply always opens the plan modal, and the run carries `allowDataLoss` only when you confirm it. A network change, `dhcp` included, still costs a full rebuild.

**Rebuild fleet** is a reset, not an apply. It nukes every VM and rebuilds the fleet from the saved config. It ignores the apply plan and skips the iPXE re-bake and the bare-metal steps. You can start it from two places:

- **Advanced: reset the fleet**, at the end of `/config/fleet`.
- The notice under the fleet row after a fleet apply failed while the fleet is still out of sync.

Both run the same `fleet-rebuild` op through the panel's launcher, destructive gate, and run tracker.

The panel reads server state only. The failure notice and the lane checks read the stack run ledger (`listRuns`, section `stack`), so they survive a page reload. A button is disabled while a running op shares a run lane with it, because the server refuses that run with a 409. Each op in `listStackOps` publishes its `lanes`.

```mermaid
flowchart LR
  save[Save config] --> row[Fleet row in the apply panel]
  row -->|destructive plan| modal[Plan modal + allowDataLoss]
  row -->|safe plan| run[fleet-apply run]
  modal --> run
  run --> ledger[(Run ledger)]
  ledger -->|failed, still out of sync| notice[Failure notice]
  notice --> reset[Rebuild fleet]
  adv[Advanced reset] --> reset
  reset --> gate[Destructive gate] --> ledger
```

These specs pin the behavior: `src/lib/fleet-lane.spec.ts`, `src/features/config/apply-model.spec.ts`, `src/components/config/-apply-panel.spec.tsx` and `src/features/config/-fleet-page.spec.tsx`.

## How it talks to the API

Vite proxies `/api` (including the `/api/fleet/shell` WebSocket for interactive VM consoles) to the lab API:

- Target defaults to `http://127.0.0.1:${LAB_PORT:-3002}` (override via `LOCAL_HYDRAOS_API_PROXY_TARGET`).
- It uses `127.0.0.1`, not `localhost`: the lab API binds IPv4 loopback by default, so a `localhost` target that resolved to `::1` first would miss it and drop all `/api` + WS traffic.

## Environment

| Env var                          | Purpose                                                      |
| -------------------------------- | ------------------------------------------------------------ |
| `LAB_WEB_PORT` / `PORT`          | Dev-server port (default `5175`; `LAB_WEB_PORT` wins).       |
| `HOST`                           | Bind address (default `127.0.0.1`; set `0.0.0.0` to expose). |
| `LAB_PORT`                       | Proxy target port for `/api` (default `3002`).               |
| `LOCAL_HYDRAOS_API_PROXY_TARGET` | Full `/api` proxy target override.                           |

## Security posture

The cockpit is loopback-bound by default for a reason: every `/api` call it proxies hits the lab API's **destructive, privileged surfaces** (stack nuke, raw SQL, root SSH-exec, root fleet ops). The lab API trusts loopback connections without a token (see `../local-lab/README.md`), so exposing this dev server off-loopback effectively exposes that control surface. Keep both on **loopback / a trusted network**.
