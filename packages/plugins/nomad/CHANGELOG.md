# Changelog

All notable changes to `@hydrahost/plugin-nomad` are documented in this file.

## [Unreleased]

### Added

- `POST /plugins/nomad/start` (`nomad:manage`, internal) registers a stopped job again from the definition Nomad kept
  after a stop without purge, with `Stop` cleared. A running job is left alone (`wasStopped: false`) and a purged
  job answers `notFound`. A caller can undo a stop when the replacement job could not be submitted.
- `POST /plugins/nomad/var-copy` (`nomad:manage`, internal) copies one Nomad Variable to another path inside the
  plugin. It merges with check-and-set, keeps keys already stored at the destination by default, and answers
  `copied`, `unchanged`, `absent` or `error` with key names only. A caller can carry a Variable to a new job path
  without ever receiving its values. The token needs `read` on the source and `write` on the destination.
- `GET /plugins/nomad/job` sets `notFound: true` on an error result when Nomad answered 404 for the job, and
  `false` for any other read failure. A caller no longer has to match the error text. An older plugin omits the field.
- `POST /plugins/nomad/stop` sets `notFound: true` on an error result when Nomad answered 404 for the job (it is not
  registered), and `false` for any other stop failure. A caller can treat a job that was never deployed as nothing to
  stop. An older plugin omits the field.
- `var-delete` route (`nomad:manage`, internal): deletes one Nomad Variable by path and namespace. The
  result is `deleted`, `absent` or `error`. A caller can remove a Variable that a zone no longer needs. The
  plugin's Nomad token needs `destroy` on the paths it deletes.
- `var-delete` now enforces an 8 s deadline (`VAR_DELETE_DEADLINE_MS`) on its Nomad requests. The read and the
  delete each carry an abort signal for the time that is left, so a slow Nomad cannot hold a delete past it. A
  delete aborted by the deadline reports that the Variable may or may not have been deleted.
- `var-merge` now enforces its 15 s deadline on the Nomad requests, not only between attempts. The read and
  the write each carry an abort signal for the time that is left, and the deadline is checked again between
  them, so a slow Nomad cannot hold a merge past the deadline. A write aborted by the deadline reports that it
  may or may not have been applied.
- The `var-merge` result has `driftedKeys`: with `keepExisting`, the names of requested keys that were
  already stored with a different value and were left as stored. A caller can tell a stale value from an
  equal one without ever receiving a value. Always empty without `keepExisting`, and a result from a hub
  that predates the field still parses (it defaults to none).
- `POST /plugins/nomad/var-merge` (`nomad:manage`) sets the keys you send on one Nomad
  Variable and keeps every other key. It writes with check-and-set on the `ModifyIndex`
  it read (`cas=0`, create-only, when the Variable is absent). On a conflict it re-reads
  and retries (5 attempts, no new attempt after 15 s), so a concurrent writer's key is
  not lost. `keepExisting` sets only absent keys, so a generated value is never rotated.
  The response carries the status and the names of the changed keys, never a value.
  `POST /plugins/nomad/var-upsert` is unchanged: it still replaces the Items wholesale,
  without check-and-set, and its description now says so.
- The var routes refuse a `.` or `..` path segment, which a URL client would normalize onto
  another Variable (for example `acl/token/self`).
- The plugin declares `nomad:inspect`, `nomad:run` and `nomad:manage`, granted to the Operator
  system role. Every route except `GET /plugins/nomad/health` now requires one of them on top of
  the operator-organization guard: `inspect` for validate, plan, status, logs, allocs, job and
  nodes, `run` for dispatch, and `manage` for submit, stop and variable upsert. Custom roles need
  the new keys to keep using these routes.
- `POST /plugins/nomad/var-exists` — metadata-only existence check for up to
  64 Nomad Variable paths. Each path is resolved with `GET /v1/vars?prefix=`
  and matched exactly, so Variable Items are never read and the response
  (`present` / `missing` path lists) can never carry values. Backs the
  admin-api deploy preflight that refuses a zone deploy while a Variable the
  job template reads is missing. `visibility: internal`, instance-operator
  gated and requires `nomad:inspect`, HTTP 200 `status: "error"` body on Nomad failures. Needs the `list`
  variable capability on the checked paths (`read` and `write` also include
  it; `destroy` does not). Nomad omits paths the token cannot `list`, so they report as
  `missing`. The README's ACL section now lists the variable capabilities for
  `var-upsert` and `var-exists`.
- `POST /plugins/nomad/submit` now registers the job with a Nomad `Submission`
  (`Source` = the HCL that was parsed, `Format: hcl2`, `Variables` = the JSON
  variables string sent to parse) so Nomad persists the spec: the UI "Job
  Spec" tab shows it and a later UI edit keeps the operator's variable values.
  New optional `source` field on the validate/plan/submit body supplies the HCL
  when `job` is already parsed; without a source no `Submission` is sent.
  Needs Nomad >= 1.6; plan is unchanged (Nomad's plan API has no `Submission`).
  **Limitation:** when the admin-api telemetry gate drops the telegraf group
  (`telemetry_mode=none`), the deploy registers without a Submission, because
  the stored HCL would not reproduce the registered job.

- `adminOrganizationId` plugin setting (host env `HYDRAOS_OPERATOR_ORG_ID`): the
  operator guard now grants access to members of the configured admin
  organization in addition to the instance-operator designation, matching the
  other operator-facing plugins. Empty string (the default) disables the
  org-id grant.
- `GET /plugins/nomad/job` — read a registered job's spec via Nomad
  `GET /v1/job/:jobId`, mapping `TaskGroups[].Tasks[]` to camelCase `config` /
  `resources` (`cpu`, `memoryMB`) / `env` for the admin "read from server"
  deploy prefill. `visibility: internal`, instance-operator gated, HTTP 200
  `status: "error"` body (empty `taskGroups`) on Nomad failures. Uses the
  existing `read-job` ACL capability.
- Observability + dispatch routes so consumers (e.g. the Hydra admin
  app) never call Nomad directly:
  - `GET /plugins/nomad/nodes` — node list stubs; `?nodeId=` reads one node with
    Meta (agent version from `Attributes["nomad.version"]` on the detail path).
  - `GET /plugins/nomad/allocs?jobId=` — allocation summaries with per-task
    states; dispatched child IDs (`facts/dispatch-…`) supported via URL-encoded
    path segments.
  - `GET /plugins/nomad/logs?allocId=&task=` — bounded single-shot log tail
    (`plain=true`, `follow=false`; `origin` start|end, `offset` default 16KB),
    not a stream. Client gained a raw-text fetch path for non-JSON bodies.
  - `POST /plugins/nomad/dispatch` — dispatch a parameterized job with optional
    `meta` and `payload` (base64-encoded for Nomad `Payload`); returns
    `dispatchedJobId` + `evalId`.
  - All four are `visibility: internal`, instance-operator gated, and return
    HTTP 200 `status: "error"` bodies on Nomad failures like the v0 routes.
  - README documents the new contract rows and required Nomad ACLs
    (`list-jobs`, `read-logs`, `dispatch-job`, cluster-level `node read`).
- `POST /plugins/nomad/stop` — Nomad DELETE deregister (`purge` optional); covered by
  unit/integration tests and optional smoke teardown after `SMOKE_SUBMIT=1`.
- Scaffold workspace package `@hydrahost/plugin-nomad` (plugin id `nomad`) with
  backend Nest module, Zod config schema, and stub `/plugins/nomad/health`
  ts-rest contract.
- Zod `NomadConfigSchema` for `NOMAD_ADDR` / `NOMAD_TOKEN` (plus optional
  namespace, region, timeout, TLS skip-verify). Registered in `plugins-config`
  with `enabled: false` so the hub boots without Nomad env vars.
- Nomad HTTP client (parse / validate / plan / submit + eval/alloc/job status
  reads) wired through Nest `NomadClient` from plugin config. Zod response
  schemas under `backend/types/`. No Vault/Prisma coupling.
- Primary `jobspecs/bridge-services.hcl` (native Nomad variables; no Hydra
  registry/Vault). Loadable via `loadJobspec('bridge-services')`.
- ts-rest contract for validate / plan / submit / status under
  `/plugins/nomad/*`, with startup-status evaluator and Nest handlers.
- Instance-operator guard on all Nomad routes; literal `bridge-services` job
  label with post-parse `job_name` ID override; nullable plan `Diff`; drop
  broken nginx sidecar; inject bridge `HOST`/`PORT`.
- `job_name` strip / ID override apply only on the shipped-jobspec path; inline
  `jobHCL` keeps variables and parsed IDs intact.
- Startup timeout message uses "job startup timed out" (not zone controller-specific).
- Host fail-closed regression: disabled Nomad routes omitted from merged contract
  (`apps/api` `nomad-fail-closed.spec.ts`); disabled requests are Nest 404.
- Mocked validate → plan → submit → status → stop integration path; expanded unit
  coverage (startup timeouts, network errors, operator guard behaviour).
- Self-hoster README: Enable, ACLs, example config (real `configSchema` / env
  names), fail-closed, managed job template, adding jobspecs. Package listed in
  root `.public-paths` for the public mirror.
- Host opt-in via `NOMAD_PLUGIN_ENABLED=true` (incomplete addr/token fails boot);
  routes stay `visibility: internal` like peer operator plugins (not in public ReDoc).
- Shipped jobspec path aligns `Job.Namespace` / HCL `namespace` with request override.
- `SHIPPED_JOBSPEC_IDS` lives in `schemas.ts` (shared by contract + loader).
- Live Nomad integration tests require explicit `NOMAD_LIVE_TEST=true`.
- `scripts/smoke.sh` / `pnpm smoke`: hub health → validate → plan (optional submit + stop).

### Changed

- The shipped `bridge-services` jobspec names the zone controller surface it runs:
  the `api` group is now the `zone` group, its `bridge-api` task is now the
  `controller` task, and the task's Nomad service registers as `controller` with
  the health check `controller-health` (tags `["controller", "api", <datacenter>]`).
  The `bridge-services` jobspec id, the `bridge_api_image` variable and the `api`
  port label are unchanged, so a redeploy keeps the same `Job.ID`; the group, task,
  service and check names change in Nomad.
  **Upgrade from the earlier example jobspec:** Nomad sees group `api` as removed
  and group `zone` as new. The job is a `system` job. One evaluation stops the
  old allocation on every node that runs it and places the new allocation on every
  eligible node.
  `max_parallel = 1` in the `update` block limits updates of an existing group.
  It does not stagger this remove-and-add change. The new allocation is not
  chained to the old one, so Nomad does not wait for the old allocation to stop
  before it starts the new one. Both use host networking and static port 80.
  Plan a maintenance window for the whole zone. Run `nomad job plan` against your
  Nomad version first. Do not rely on `max_parallel` or `auto_revert` to avoid
  the interruption. The job id does not change. The Nomad service `bridge-api` is now `controller`.
  The tag `bridge-api` is now `controller`.
  The check `bridge-api-health` is now `controller-health`.
  Anything that looks the service up by name or by tag must change.
- Replaced the plugin-local `InstanceOperatorGuard` with the shared
  `PluginOperatorGuard` from `@hydrahost/plugin-sdk/nest`, wired to
  `adminOrganizationId` via the `PLUGIN_OPERATOR_ADMIN_ORG` provider — same
  behavior, one guard implementation across plugins.

### Removed

- The `dns` (bind9) and `dhcp` (kea-dhcp4) groups of the shipped `bridge-services` jobspec, and its
  required `bind_image` and `kea_image` variables. The zone controller serves DNS and DHCP itself.
  Stop passing both variables. A redeploy removes both groups from an existing `bridge-services`
  job. The cluster no longer needs `privileged` Docker tasks, the `net_raw`, `net_admin` and
  `net_bind_service` capabilities, or free host ports 53 and 11111 for this job.

### Fixed

- `var-merge` with `keepExisting` tests for a stored key with `Object.hasOwn`. A requested key named like an
  `Object.prototype` member (`toString`, `constructor`) was taken for a stored key and never written.
