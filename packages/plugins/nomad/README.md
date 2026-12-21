# `@hydrahost/plugin-nomad`

Public Hydra OS plugin that drives a customer-supplied [Nomad](https://www.nomadproject.io/)
cluster for Hydra OS-oriented jobs (`validate` → `plan` → `submit` → `status` → `stop`),
plus read/dispatch routes (`nodes`, `allocs`, `logs`, `dispatch`) so consumers never
call Nomad directly.

## Enable

The plugin ships **off**. Set `HYDRAOS_PLUGIN_NOMAD_ENABLED=true` to opt in (never from
`NOMAD_ADDR` alone). With the flag set, missing/invalid `NOMAD_ADDR` /
`NOMAD_TOKEN` fail hub boot with `Plugin "nomad" config validation failed`.
Without the flag the hub boots with no Nomad routes.

To turn it on:

1. Create a Nomad ACL token with the permissions below (namespace-scoped; not a
   management token).
2. Set `NOMAD_ADDR`, `NOMAD_TOKEN`, and `HYDRAOS_PLUGIN_NOMAD_ENABLED=true` (see
   [Example config](#example-config)).
3. Restart the hub. Confirm `GET /api/v1/plugins/nomad/health` returns
   `{ "ok": true, "pluginId": "nomad" }` when called as an instance operator.
4. Prefer a dry run: `POST .../validate` then `.../plan` before `.../submit`.

Invalid or missing required settings cause hub boot to fail with
`Plugin "nomad" config validation failed` when the plugin is enabled.

## Required Nomad ACLs / permissions

Minimum capabilities for the token in `NOMAD_TOKEN` (per target namespace):

| Capability     | Why                                                             |
| -------------- | --------------------------------------------------------------- |
| `parse-job`    | HCL → Job JSON via the Nomad parse API                          |
| `submit-job`   | validate / plan / register (create-update) / stop-deregister    |
| `read-job`     | status polling, `job` spec reads, and `allocs`                  |
| `list-jobs`    | job listings backing `allocs` reads                             |
| `read-logs`    | `logs` — task log reads via the client fs API                   |
| `dispatch-job` | `dispatch` — dispatching instances of parameterized target jobs |

The `nodes` route additionally needs a node policy block (node ACLs are
cluster-level, not namespaced):

```hcl
node {
  policy = "read"
}
```

The Variable routes need a `variables` block in the namespace rule. Nomad's
variable capabilities are `list`, `read`, `write`, and `destroy`; `read` and
`write` both include `list`, and `destroy` does not.

| Route        | Variable capability on the requested paths                  |
| ------------ | ----------------------------------------------------------- |
| `var-upsert` | `read` + `write` (pre-write compare and read-back verify)   |
| `var-exists` | `list` (metadata only; `read` or `write` also satisfies it) |

Nomad drops paths the token cannot `list` from list results without an error,
so `var-exists` reports such a path as `missing`. Grant `list` alone on paths
the hub only checks, so the token cannot decrypt them:

```hcl
namespace "brokkr-bridge" {
  variables {
    path "nomad/jobs/*" {
      capabilities = ["read", "write"]
    }
    path "brokkr-bridge/env" {
      capabilities = ["list"]
    }
  }
}
```

Optional: restrict the token to a single namespace and node pool that matches
your jobspec variables. Do not use a global management token in production.

## Example config

Environment (real `configSchema` field ↔ env mapping):

```bash
# Required to enable (all three)
export HYDRAOS_PLUGIN_NOMAD_ENABLED="true"
export NOMAD_ADDR="http://127.0.0.1:4646"   # settings.address
export NOMAD_TOKEN="00000000-0000-0000-0000-000000000000"  # settings.token (placeholder)

# Optional
export NOMAD_NAMESPACE="default"            # settings.namespace (default: default)
export NOMAD_REGION="global"                # settings.region (omit to use agent default)
export NOMAD_HTTP_TIMEOUT_MS="30000"        # settings.timeoutMs (default: 30000)
# export NOMAD_SKIP_VERIFY="true"           # settings.tlsSkipVerify — lab only
```

| Env var                        | Setting         | Required when enabled | Notes                                                                                         |
| ------------------------------ | --------------- | --------------------- | --------------------------------------------------------------------------------------------- |
| `HYDRAOS_PLUGIN_NOMAD_ENABLED` | (host flag)     | yes (`true`)          | Opt-in intent. Incomplete addr/token then fails boot (does not silently stay disabled).       |
| `NOMAD_ADDR`                   | `address`       | yes                   | Nomad HTTP API base URL                                                                       |
| `NOMAD_TOKEN`                  | `token`         | yes                   | ACL token SecretID (`X-Nomad-Token`)                                                          |
| `NOMAD_NAMESPACE`              | `namespace`     | no                    | Defaults to `default`                                                                         |
| `NOMAD_REGION`                 | `region`        | no                    | Uses the Nomad agent default when unset                                                       |
| `NOMAD_HTTP_TIMEOUT_MS`        | `timeoutMs`     | no                    | Defaults to `30000`                                                                           |
| `NOMAD_SKIP_VERIFY`            | `tlsSkipVerify` | no                    | Lab only. Skips TLS verify; the client logs a warning when enabled. Do not use outside a lab. |

Host registry (`plugins-config`) sets `enabled` from `HYDRAOS_PLUGIN_NOMAD_ENABLED=true`
and validates settings via `NomadConfigSchema`.

Examples use placeholder tokens and `127.0.0.1` only — no private registries or
host-specific DNS.

## Fail-closed behavior

While disabled (default — no `HYDRAOS_PLUGIN_NOMAD_ENABLED=true`):

- Nomad routes are **not** merged into the hub contract.
- Requests to `/api/v1/plugins/nomad/*` return Nest **404** (not a dedicated
  “plugin disabled” status).
- No Nomad client is constructed; missing Nomad env vars do not fail boot.

Regression coverage:
`apps/api/src/plugin-host/__test__/nomad-fail-closed.spec.ts`.

## Security

All `/plugins/nomad/*` routes require an **operator** identity via the shared
`PluginOperatorGuard` from `@hydrahost/plugin-sdk/nest`: the instance operator
always passes, and members of the org configured in `adminOrganizationId` also
pass. Ordinary tenant users cannot call validate, plan, submit, status, or stop.

Every route except `GET /plugins/nomad/health` also requires a permission, so
passing the guard is not enough. A caller whose role lacks the key gets a 403:

| Permission      | Routes                                                           |
| --------------- | ---------------------------------------------------------------- |
| `nomad:inspect` | validate, plan, status, logs, allocs, job, nodes, var-exists     |
| `nomad:run`     | dispatch                                                         |
| `nomad:manage`  | submit, stop, start, var-upsert, var-merge, var-copy, var-delete |

`var-upsert` replaces the stored Items of a Variable wholesale and is not
check-and-set, so it drops a key that another writer added. Use `var-merge` for
any Variable with more than one writer. `var-delete` removes one Variable by path
and answers `deleted`, `absent` (nothing was stored) or `error`. Nomad answers 204 for
a delete of an absent Variable, so the plugin reads first to tell the two apart. It
is internal: the hub calls it, and it needs the same fail-closed route guard as the
other Variable writes.

The Nomad token the plugin uses needs `destroy` on Variables, as well as `read`
and `write`, because `var-delete` removes a Variable. Grant it in the
`brokkr-bridge` namespace for the paths the hub deletes: `nomad/jobs/*` (the
task and job-wide Variables of a deleted zone) and
`brokkr-bridge/*/application/bridge/ssh` (the legacy per-zone copy). Without
`destroy` every delete answers `error`; the hub reports each one by path (see the
admin API README, "Cleanup of per-zone Variables"), and the zone delete or the
seed still succeeds. `var-merge` reads the Variable, sets
only the keys you send, and writes with check-and-set on the `ModifyIndex` it
read (create-only when the Variable is absent). On a conflict it re-reads and
retries, up to 5 attempts and never starting an attempt after 15 s. The 15 s also
bound each request: the read and the write carry the time that is left and are
aborted when it runs out. A write aborted that way may or may not have been
applied, and the error says so. With
`keepExisting` a key that is already stored keeps its value, so a generated
secret is never rotated, and a stored key whose value differs from the one you
sent is named in `driftedKeys` and left as stored. The response carries a status
and key names (`changedKeys`, `driftedKeys`). It never carries a value.

`start` registers a job again that was stopped without purge: it reads the job
Nomad kept and submits it with `Stop` cleared. A job that is not stopped is left
alone (`wasStopped: false`), and a purged one answers `notFound`.

`var-copy` reads one Variable (`from`) and merges its Items into another (`to`)
inside the plugin, with the same check-and-set loop and 15 s deadline as
`var-merge`. A key already stored at `to` keeps its value unless `keepExisting`
is `false`. It answers `copied`, `unchanged`, `absent` (no source) or `error`, with
key names only. The Nomad token needs `read` on `from` and `write` on `to`.

Owner, Admin and the Operator system role hold all three. Member and custom
roles do not unless they are granted the keys.

`submit` accepts caller-supplied `jobHCL` / parsed `job` JSON as well as the
shipped jobspec. Treat the Nomad ACL token as highly privileged: anyone who can
call `submit` as an instance operator can schedule arbitrary Docker workloads on
clients the token can place onto.

## HTTP contract

Routes (under the host `API_PREFIX`, typically `/api/v1`):

| Method | Path                        | Purpose                                                   |
| ------ | --------------------------- | --------------------------------------------------------- |
| `GET`  | `/plugins/nomad/health`     | Liveness stub (does not contact Nomad)                    |
| `POST` | `/plugins/nomad/validate`   | Parse (if needed) + Nomad validate                        |
| `POST` | `/plugins/nomad/plan`       | Parse (if needed) + Nomad plan                            |
| `POST` | `/plugins/nomad/submit`     | Parse (if needed) + register/update job                   |
| `GET`  | `/plugins/nomad/status`     | One-shot startup snapshot for a `jobId`                   |
| `POST` | `/plugins/nomad/stop`       | Stop/deregister a job (`purge` optional)                  |
| `POST` | `/plugins/nomad/start`      | Register a stopped (not purged) job again                 |
| `GET`  | `/plugins/nomad/job`        | Read a registered job spec (deploy prefill)               |
| `GET`  | `/plugins/nomad/nodes`      | List client nodes; `nodeId` reads one with meta           |
| `GET`  | `/plugins/nomad/allocs`     | List allocations for a `jobId` (child IDs ok)             |
| `GET`  | `/plugins/nomad/logs`       | Single-shot task log tail for an `allocId`                |
| `POST` | `/plugins/nomad/dispatch`   | Dispatch an instance of a parameterized job               |
| `POST` | `/plugins/nomad/var-upsert` | Idempotently write one Nomad Variable (status only)       |
| `POST` | `/plugins/nomad/var-exists` | Metadata-only existence check for a set of Variable paths |
| `POST` | `/plugins/nomad/var-merge`  | Set some keys of one Variable, check-and-set (names only) |
| `POST` | `/plugins/nomad/var-copy`   | Copy one Variable's Items to another path (names only)    |
| `POST` | `/plugins/nomad/var-delete` | Delete one Variable (status only)                         |

Validate / plan / submit bodies accept `job` (parsed JSON), `jobHCL`, or
`jobspecId` (default `bridge-services`) plus optional `variables` / `namespace`.
Submit is Nomad create-or-update by `Job.ID`. Submit also sends a Nomad
`Submission` (`Source` = the HCL, `Format: hcl2`, `Variables` = the JSON string
passed to parse) so Nomad stores the spec: the UI "Job Spec" tab renders it and
a later edit from the UI keeps the variable values. When `job` is pre-parsed,
pass the original HCL as `source` to get the same behaviour; without a source
no `Submission` is sent. Requires Nomad >= 1.6 (older servers ignore the field;
the plan endpoint has no `Submission`, so plan never carries one). Status is a
single snapshot; the
caller owns polling. Stop body is `{ jobId, purge?, namespace? }` — `purge: false`
(default) deregisters so the same ID can be re-registered; `purge: true` also
removes Nomad GC history (useful for lab/smoke teardown). Schemas export from
`@hydrahost/plugin-nomad/contract`.

Observability + dispatch routes (so consumers never talk to Nomad directly):

- `nodes` — `GET /v1/nodes` list stubs mapped to `{ id, name, status,
  schedulingEligibility, datacenter, nodePool, address, version, drivers }`.
  List stubs do not carry Meta; pass `?nodeId=` to read `GET /v1/node/:id` and
  get a single-element `nodes` array with `meta` populated (agent `version`
  comes from `Attributes["nomad.version"]` on that path).
- `job` — `GET /v1/job/:jobId` mapped to `{ jobId, name, jobStatus, taskGroups }`
  where each task carries `config` (driver Config), `resources`
  (`cpu`/`memoryMB`), and `env`. Backs the admin "read from server" deploy
  prefill; `namespace` override and URL-encoded job IDs work like `allocs`.
- `allocs` — `GET /v1/job/:jobId/allocations` mapped to per-alloc summaries
  (`nodeId`/`nodeName`, `clientStatus`, `taskGroup`, per-task
  `state`/`failed`/`finishedAt`, `createTime`/`modifyTime`). Dispatched child
  IDs like `facts/dispatch-…` work — path segments are URL-encoded.
- `logs` — `GET /v1/client/fs/logs/:allocId` with `plain=true`, `follow=false`:
  a bounded one-shot text read, **not** a stream. Query: `allocId`, `task`,
  `type` (`stdout`|`stderr`, default `stdout`), `origin` (`start`|`end`,
  default `end`), `offset` bytes (default 16384 — the tail size when
  `origin=end`). Returns `{ text, allocId, task, type, origin, offset }`.
- `dispatch` — `POST /v1/job/:jobId/dispatch` with optional `meta`
  (string→string) and `payload` (plain string; the plugin base64-encodes it for
  Nomad `Payload`). `namespace` override behaves like `stop`. Returns
  `{ dispatchedJobId, evalId }` mapped from `DispatchedJobID` / `EvalID`.

Step failures return HTTP 200 with `status: "error"` in the body (not 502).

Routes use `visibility: internal` (same as other operator plugins), so they do
**not** appear in the tenant-facing public ReDoc (`/api/redoc`). Contract shapes
live in `@hydrahost/plugin-nomad/contract`. A future operator-tier OpenAPI doc
may surface them; runtime auth remains instance-operator only either way.

## Managed job template

Shipped under `jobspecs/`. The primary template is **`bridge-services.hcl`** —
a public-safe, bridge-services–equivalent system job (a `zone` group)
using native Nomad `variable` blocks. Load it from backend code via
`loadJobspec('bridge-services')`.

HCL block labels cannot interpolate variables, so the shipped job label is the
literal `bridge-services`. On the **shipped jobspec** path only, pass
`variables.job_name` to override `Job.ID` / `Name` after parse (that key is
stripped before Nomad `Variables`). Inline `jobHCL` passes `variables` through
unchanged and keeps the parsed job ID.

### `bridge-services` variables

| Variable           | Type   | Required               | Purpose                                                                   |
| ------------------ | ------ | ---------------------- | ------------------------------------------------------------------------- |
| `job_name`         | string | no (shipped path only) | Overrides Nomad `Job.ID` after parse for shipped jobspecs; not an HCL var |
| `datacenter`       | string | yes                    | Target Nomad datacenter                                                   |
| `zone_id`          | string | yes                    | Hydra OS zone id injected into task env                                   |
| `bridge_api_image` | string | yes                    | Image that honours `HOST`/`PORT` and serves `/api/health`                 |
| `namespace`        | string | no (default `default`) | Nomad namespace                                                           |
| `node_pool`        | string | no (default `default`) | Nomad node pool                                                           |
| `priority`         | number | no (default `80`)      | Nomad job priority                                                        |

The `zone` group's `controller` task sets `HOST=0.0.0.0` and
`PORT=${NOMAD_PORT_api}` so the zone controller API image (`bridge_api_image`)
listens on the advertised static port (default 80). That exposes the zone
controller REST surface on the node IP — firewall accordingly. There is no nginx
sidecar in v0.

### Nomad cluster requirements

The shipped system job expects:

- Free static host port **80** on every eligible client
- `network_mode = "host"` on all tasks

## Adding another jobspec

1. Add `jobspecs/<id>.hcl` with its own `variable` blocks (keep private registry /
   Vault / internal DNS out of this package). Use a **literal** job label.
2. Add the id to `SHIPPED_JOBSPEC_IDS` in `schemas.ts` (single source for the Zod
   contract `jobspecId` enum and the runtime filesystem allowlist).
3. Document the new variables in this README. On the shipped path, `variables.job_name`
   is reserved for post-parse `Job.ID` override and is stripped from Nomad Variables —
   do not declare `variable "job_name"` in a shipped HCL unless you change that contract.
4. Add a load + real parse smoke test under `backend/__test__/`.

## Testing

```bash
pnpm --filter @hydrahost/plugin-nomad test
```

Default CI path is fully mocked (no Nomad network). The deploy pipeline
integration (`backend/__test__/deploy-pipeline.int.spec.ts`) asserts contract
field values for validate → plan → submit → status → stop against a stubbed fetch.

Optional live checks (skipped unless set):

| Env                                                   | What runs                                        |
| ----------------------------------------------------- | ------------------------------------------------ |
| `nomad` on `PATH`                                     | `nomad job run -output` parse of the shipped HCL |
| `NOMAD_LIVE_TEST=true` + `NOMAD_ADDR` + `NOMAD_TOKEN` | live parse + validate of the shipped jobspec     |

Host fail-closed (plugin disabled → Nest 404) is covered in
`apps/api/src/plugin-host/__test__/nomad-fail-closed.spec.ts`.

## Smoke against a running hub

Minimal end-to-end check without admin/BMBO: enable the plugin on the hub
([Enable](#enable)), then:

```bash
export HUB_BASE_URL="http://127.0.0.1:3000/api/v1"
export HUB_OPERATOR_API_KEY="…"   # instance-operator API key
pnpm --filter @hydrahost/plugin-nomad smoke
# optional: also register the job — SMOKE_SUBMIT=1 pnpm --filter @hydrahost/plugin-nomad smoke
# with submit, stop+purge runs afterward unless SMOKE_KEEP=1
```

Default smoke runs **health → validate → plan** only (no schedule). With
`SMOKE_SUBMIT=1`, smoke also submits, polls status once, then
`POST .../stop` with `purge: true` (skip teardown with `SMOKE_KEEP=1`).
Responses are written under `/tmp/nomad-smoke-*.json`. Override sample images /
datacenter by editing `scripts/smoke.sh` or posting the same JSON with `curl`.

## License

Apache-2.0
