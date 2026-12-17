# sql-seed

Numbered SQL applied to the hub Postgres (`brokkr`) by the `devenv up` DAG, in two
slots: the static `.sql` glue (e.g. lifecycle NOTIFY triggers) runs early via the
**`sql-seed:notify`** task (right after Prisma migrate); the generator-driven
device/catalog/listing seed runs later via the **`sim:seed`** task (after the Hub
admin org bootstrap, before `fleet:init`).

- Files run in lexical order — prefix with `NN-` (e.g. `01-`, `20-`) to order them.
- Each runs with `ON_ERROR_STOP=1`; write them **idempotent** (`CREATE OR REPLACE`,
  `DROP ... IF EXISTS`, `INSERT ... ON CONFLICT`) since they re-run every bring-up.
- This is **sim-only** glue applied _on top of_ the hub schema — it is NOT part of
  the hub's own Prisma migrations, so nothing here is invasive to the hub.

Drop in whatever bootstrap data or DB instrumentation you want.

## Two kinds of file

- **Static `.sql`** — applied verbatim (schema glue, instrumentation).
- **Generator `NN-name.py`** — executed by the runner; each **prints SQL to
  stdout**, which the runner materializes to `_generated/NN-name.sql` (gitignored)
  and then applies. Generators do the dynamic work that plain SQL can't — read
  `fleet.yml`, glob+hash `~/.ssh/*.pub` — and emit
  idempotent SQL. Runtime FKs (user ids, zone context, OS ids) are resolved at
  apply-time via subqueries inside the emitted SQL, so generators need no DB
  connection. They import the same pure shapers the Python seed uses
  (`local.derived`, `local.seed.storage`, `local.seed.netplan`,
  `local.seed.ssh_keys`) — logic stays single-sourced.

Generators are run by the **`sim:seed`** devenv task
(`apps/local-sim/scripts/tasks/sql-seed-run.sh`), which (1) waits for the Hub admin
bootstrap to create the org, (2) regenerates `_generated/*.sql`, (3) applies only the
generated `_generated/*.sql`, in numeric order, (4) imports the OS-layer catalog with the hub's
`seed-from-manifest` and pins that build as the platform default. It is the sim seed (it replaced the
former `python -m local.seed` SimSeeder) and runs **after the Hub is up, before
`fleet:init`** — also on demand via `devenv tasks run sim:seed` or the control center
"Seed DB" op. The early post-migrate `sql-seed:notify` slot applies the static `.sql`
(the notify triggers) pre-hub.

## Current files

- `20-lifecycle-change-notify.sql` — `pg_notify('sim_lifecycle', …)` triggers on
  the lifecycle tables so the e2e harness can record a real-time DB-change
  timeline (the Postgres analog of Redis keyspace notifications).
- `30-ssh-keys.py` — `~/.ssh/*.pub` → `SshKeys` (userId via `User.email` subquery).
- `45-zone.py` — sim `Zone` + role=Bridge `Device` (+ `Bridge`).
- `46-prefixes.py` — per-zone `IpamPrefixVlanRole` + primary/management `Prefix`
  rows, each with a `.1` `Gateway` (optional DHCP mode + pool on primary).
- `47-vrfs-vlan-groups.py` — org-scoped `Vrf` (`sim-vrf`) + per-zone `VlanGroup`;
  attaches existing prefixes to the VRF so admin IPAM relation counts are non-zero.
- `48-vlans-ip-ranges.py` — per-zone `Vlan` rows (data/mgmt/reserved) + always-on
  admin `IpRange` pools on primary/management prefixes (DHCP pools from 46 are
  optional extras); links prefixes→VLANs so VLAN `prefixCount` is non-zero.
- `49-device-prune.py` — soft-deletes the sim-numbered `Device` rows of departed tail nodes
  and of `seed: none` nodes, with their `Interface`/`IpAddress` rows, so the hub can take the
  BMC address when a scan commissions the node. SQL only: after a `fleet-rebuild` or add-node seed,
  `fleet.py` withdraws the retired devices' bridge Redis atoms (`local.device_atoms`); the other
  seed paths leave that to the hub reconciler.
- `50-devices.py` — per-VM `Device`/`Server`/`storageLayouts`/`netplanOverride`/
  `StorageDrive`/`Cpu`/`MemoryConfig`/`DeviceFirmware`/`Gpu` + enriched
  `Interface` rows (eth0/IPMI/ib0) from `fleet.yml` (site/location/supplier via
  `Zone` subquery).
- `51-commissioning-devices.py` — `seed: commissioning` fleet nodes → `role=NULL`
  commissioning devices (IPMI address; eth0 carries the node's static data-plane
  address, or stays MAC-only under `network.dhcp`). A `seed: none` node gets no row from any
  generator, and `49` retires the row an earlier seed mode left at its position: only a
  BMC-subnet scan finds it.
- `53-unassigned-devices.py` — two static `PLANNED` / `role=NULL` devices
  (`unassigned-1` / `unassigned-2`) for admin Create Switch/Server pickers
  (`adminListDevices?role=unassigned`). Independent of fleet.yml.
- `54-infiniband.py` — converges each VM's synthetic IB port and the zone typing on the
  `ufmSim.enable` knob (`UFM_SIM_*` via `config.UfmSimSettings`): on, `ib0` retires and the
  ufm zone is typed `INFINIBAND` / `BROKKR`; off, `mlx5_0` retires and that typing is cleared.
- `55-dcim.py` — DCIM / Circuits / BGP / Tags / Device-Models test data hung off
  the seeded servers: a model on each `cpu-N`, one rack (`SIM-R1`) with every
  device + four peer infra devices (switch/PDU/console-server/patch-panel) racked
  on it, ports + cables wiring them, plus tags, ASNs/BGP sessions, and a circuit.
  Runs after `50-devices` (servers must exist) and before `60-listing`.
- `60-listing.py` — pricing + `isListed` on every sim Server (set-based).
- `61-device-diagnostics.py` — historical `DeviceTestRun` and ended-deployment
  `DeviceDiagnostics` records for the first two sim servers.
- `62-device-documents.py` — sample `DeviceDocument` rows on the first two sim
  servers for the admin Documents tab (`uploadedBy` = `hydraos@hydraos.local`).
