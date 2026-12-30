<div align="center">

<img alt="HydraOS" src="brand/hydraos.png" width="420" />

**The Operations Layer for AI Factories**

[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Latest release](https://img.shields.io/github/v/release/Hydra-Host/Hydra-OS?label=release&sort=semver)](https://github.com/Hydra-Host/Hydra-OS/releases/latest)
[![Documentation](https://img.shields.io/badge/docs-brokkr.hydrahost.com-blue.svg)](https://brokkr.hydrahost.com/docs)

[Try the Sim Lab](#try-it-in-the-sim-lab) |
[Deploy to Bare Metal](#deploy-to-bare-metal) |
[Architecture](docs/architecture.md) |
[Developing](#developing-hydraos) |
[Contributing](CONTRIBUTING.md) |
[Plugins](CONTRIBUTING-PLUGINS.md)

</div>

HydraOS is the bare-metal orchestration platform to drive an AI Factory. This is a **Turborepo monorepo** holding the full stack — the customer-facing hub, the zone-side spoke gateway, the device agent, a CLI, and an in-repo simulated fleet for trying and testing it — sharing contracts and types via workspace packages.

## Contents

- [Capabilities](#capabilities)
- [Architecture at a Glance](#architecture-at-a-glance)
- [Server Lifecycle](#server-lifecycle)
- [Try It in the Sim Lab](#try-it-in-the-sim-lab) — explore, test, and rehearse on a simulated fleet
- [Getting Started](#getting-started) — boot the sim lab on your machine
- [Deploy to Bare Metal](#deploy-to-bare-metal) — production hub, zone controllers, and real servers
- [Developing HydraOS](#developing-hydraos) — commands, database, API, auth, testing
- [Operations](#operations) — rolling deploys
- [Repository Tour](#repository-tour)
- [Tech Stack](#tech-stack) · [Glossary](#glossary) · [Contributing](#contributing) · [License](#license)

## Capabilities

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>Commissioning</h3>
      Scans management subnets for BMCs over IPMI and Redfish, seals their
      credentials to the zone, inventories the hardware, and standardizes BIOS. Every server is qualified with a wipe and a test
      provision before it goes to inventory.
    </td>
    <td width="33%" valign="top">
      <h3>Provisioning</h3>
      Employs a composable layering scheme to assemble the OS at provision time from a pinned base and component layers, such as NVIDIA drivers, CUDA, and Docker, instead of golden images. Adds disk layouts with LVM and software RAID, LUKS2 encryption, cloud-init, bring-your-own OS over iPXE, and confidential computing.
    </td>
    <td width="33%" valign="top">
      <h3>Networking</h3>
      A built-in IPAM for prefixes, addresses, VLANs, VRFs, and ASNs. Zone
      controllers serve DHCP, PXE, and DNS from it with no per-machine boot
      configuration, and a floating virtual IP follows the elected zone
      controller through a failover. Zones are flat or VPC: VPC zones isolate
      tenants' east-west traffic through an SDN provider plugin (Netris ships
      with HydraOS). Each zone declares its east-west fabric as Ethernet, RoCE,
      or InfiniBand. HydraOS configures RoCE hosts for the fabric (DOCA tooling,
      lossless QoS, PCIe ACS, and IOMMU settings) and sets InfiniBand node
      descriptions on the servers it provisions.
    </td>
  </tr>
  <tr>
    <td valign="top">
      <h3>Monitoring</h3>
      Zone heartbeats mark each zone online or offline, and an optional BMC
      health check probes every server every five minutes. OpenTelemetry
      traces, logs, and metrics, Telegraf hardware telemetry, and Grafana
      dashboards in <code>packages/telemetry</code>.
    </td>
    <td valign="top">
      <h3>Security and Sanitization</h3>
      Wipes every disk on provision and deprovision to NIST SP 800‑88, and every disk group except the data groups a tenant chooses to keep on reprovision, with an evidence report for each wipe. BMC credentials are sealed to their zone, devices
      authenticate with their own tokens, and an audit log,
      RBAC, and single sign-on cover the people.
    </td>
    <td valign="top">
      <h3>Tenancy and Capacity</h3>
      Supply and demand organizations share one instance. List servers for rent
      with on-demand and floor pricing, extend private reservation invites, and
      sell idle hardware as interruptible capacity.
    </td>
  </tr>
</table>

**Extend it with plugins.** One npm package can add to the hub API and UI, the zone controller, and the device agent, with its own Postgres schema, UI slots, lifecycle events, and fail-closed gates. See the [plugins overview](https://brokkr.hydrahost.com/docs/extend/plugins-overview) and [CONTRIBUTING-PLUGINS.md](./CONTRIBUTING-PLUGINS.md). Drive everything through the [REST API](https://brokkr.hydrahost.com/docs/brokkr-api-overview), the [CLI](https://brokkr.hydrahost.com/docs/api/cli), [webhooks](https://brokkr.hydrahost.com/docs/brokkr-api-webhooks), or the [MCP server for AI agents](https://brokkr.hydrahost.com/docs/api/ai-agents-and-mcp).

## Architecture at a Glance

One **hub** runs the control plane. A **zone controller** runs on site in each zone and drives that zone's servers through their BMCs and the provisioning network.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/readme/architecture-dark.svg" />
  <img alt="HydraOS architecture. Operators and customers use the hub at a central site through the web UI, API, and CLI. The hub runs with Postgres and Redis. A zone controller in each zone exchanges jobs and results with the hub and drives that zone's servers through their BMCs and network boot. Installed servers phone home to the hub." src="brand/readme/architecture-light.svg" width="100%" />
</picture>

| Component       | Runs                          | Does                                                                   | Code                                                                | Learn more                                                                                                                       |
| --------------- | ----------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Hub             | Central site                  | API and web UI; owns the database, auth, and the provisioning sagas    | [`apps/api`](./apps/api/)                                           | [How the hub works](https://brokkr.hydrahost.com/docs/brokkr-components)                                                         |
| Zone controller | On site, one or more per zone | Runs each saga step; drives BMCs; serves DHCP, PXE, and DNS            | [`apps/zctrl`](./apps/zctrl/)                                       | [Zone controller guide](./apps/zctrl/README.md) · [High availability](https://brokkr.hydrahost.com/docs/zones/high-availability) |
| Device agent    | Discovery and rescue OS       | Holds a gRPC session to the zone controllers and runs named operations | [`apps/live-agent`](./apps/live-agent/)                             | [Device agent guide](https://brokkr.hydrahost.com/docs/infrastructure/host-agent)                                                |
| Shared protocol | Library                       | Zod schemas for every core zone controller↔agent operation             | [`packages/zctrl-agent-protocol`](./packages/zctrl-agent-protocol/) | [Operation schemas](./packages/zctrl-agent-protocol/src/operations/)                                                             |

Results flow hub-ward through a shared `results:inbox` queue.

Refer to [How the components divide the work](https://brokkr.hydrahost.com/docs/brokkr-components) for the hub, zone controller, and agent in depth, and to [`docs/architecture.md`](./docs/architecture.md) for diagrams (product topology, the local-dev stack, and the bring-up DAG).

## Server Lifecycle

HydraOS takes a server from racked and cabled to rented, and back again. Day 0 commissions hardware into qualified inventory. Day 1 a demand customer tenant provisions a server. Day 2 operates it and, when the tenant leaves, sanitizes it and returns it to inventory.

| Stage                 | What HydraOS does                                                                                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Day 0: Commission** | Discovers BMCs over IPMI and Redfish, seals their credentials to the zone, inventories the hardware, standardizes BIOS, and qualifies each server with a wipe, a test provision, and a second wipe.                                                                |
| **Day 1: Provision**  | Builds the OS from layers, applies disk layouts and LUKS encryption, network-boots the server over iPXE with cloud-init, and enables confidential computing when requested. The machine phones-home to the hub indicating the provision completed.                 |
| **Day 2: Operate**    | Power control, rescue mode, health checks, and telemetry. Provision and deprovision sanitize every disk to NIST SP 800‑88. A reprovision wipes every disk group except data groups the tenant chooses to keep. A deprovision then returns the server to inventory. |

Every provision, reprovision, power operation, and deprovision runs as a tracked lifecycle job with an enforced state machine, an event timeline, and watchdogs that drive stalled jobs to a verdict. Refer to [Commission your first servers](https://brokkr.hydrahost.com/docs/get-started/first-servers) for Day 0 and to the [deployment lifecycle](https://brokkr.hydrahost.com/docs/deployments/lifecycle) for Days 1 and 2.

## Try It in the Sim Lab

### From Evaluation to Production

Adopt HydraOS one phase at a time,

1. **Sim lab.** Run the whole platform on a laptop with no hardware. [Getting Started](#getting-started) boots it.
2. **Real servers.** Point the lab at a few spare servers and commission them for real. See the [sim lab guide](https://brokkr.hydrahost.com/docs/get-started/sim-lab#bare-metal-mode).
3. **Production.** Deploy a hub and a zone controller for your first zone, then add zones as you expand. See [Deploy to Bare Metal](#deploy-to-bare-metal).

Whether you are standing up your first bare-metal cloud or replacing tooling you have run for years, you can evaluate HydraOS end to end before you change anything in your datacenter. Provisioning and Day 2 operations run against the simulated fleet, and commissioning runs against added VMs or your real servers.

One command boots the whole platform on one machine: the hub, a zone controller, the control center, and a fleet of qemu virtual machines whose BMCs speak real IPMI and Redfish. It needs no hardware, no Vault, and no external infrastructure. A provision runs the real boot chain: the server powers on through its BMC, iPXE chains to the zone controller, the discovery OS installs the chosen OS, and the installed OS phones home. The lab runs the same hub, zone controller, and boot chain you deploy in production.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="brand/readme/sim-lab-dark.svg" />
  <img alt="From evaluation to production in three steps. Step 1, the sim lab: one command, task up, boots the control center, the hub, a zone controller, and a simulated fleet of qemu virtual machines, each with its own BMC speaking IPMI and Redfish, on one laptop or Linux host, with one-click scenarios such as the full lifecycle, rescue boot, cloud-init, OS layers, disk layouts, zone controller failover, and VRRP failover. Step 2, real servers: your spare servers join the lab, powered over Redfish, PXE-booted, and commissioned into inventory by the same zone controller. Step 3, production: the same hub and zone controller deployed with Docker Compose, Helm, or Nomad, with a zone controller in each zone." src="brand/readme/sim-lab-light.svg" width="100%" />
</picture>

Take the control center's **Guided Deploy** tour, run any scenario against the live stack, reshape the fleet's zones and nodes with a drift check before you apply, or change the code and exercise it against the fleet.

## Getting Started

Getting Started boots the [sim lab](#try-it-in-the-sim-lab). This repo runs locally on a declarative **devenv** environment — no manual toolchain installs, no Docker for the datastores. If you've never used devenv, read the 60-second primer first; then the from-scratch steps take you from a clean machine to a fully running stack.

| Step                              | Section                                                                                                                     |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1. Learn the moving parts         | [New to devenv?](#new-to-devenv-the-60-second-mental-model)                                                                 |
| 2. Check your machine             | [Prerequisites](#prerequisites)                                                                                             |
| 3. Install and bring the stack up | [From scratch](#from-scratch-a-fresh-machine)                                                                               |
| 4. Find what's running and log in | [What just came up](#what-just-came-up) · [First-time login](#first-time-login)                                             |
| 5. Work with the stack            | [Day-to-day](#day-to-day) · [Control center](#driving-the-control-center) · [Multiple stacks](#running-more-than-one-stack) |
| 6. When something breaks          | [Troubleshooting](#troubleshooting-first-run)                                                                               |

### New to devenv? (the 60-second mental model)

A handful of tools work together so that _one command_ brings up the whole stack:

| Tool                | Role                                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Nix**             | A package manager that installs an exact, reproducible toolchain (Node, pnpm, Python, qemu, …) pinned per-repo. No "works on my machine".                       |
| **devenv**          | Describes this repo's environment (the toolchain + the datastores + every process) declaratively in `devenv.nix` + `devenv/modules/*.nix`.                      |
| **direnv**          | Auto-loads that environment the moment you `cd` into the repo, so the pinned toolchain is on your `PATH` (no `nvm`/`pyenv`/etc.).                               |
| **process-compose** | Supervises the running stack (datastores, hub, spoke, control center, fleet) over a socket, restarts crashed processes, and powers `task logs` / `task status`. |

The flow: **run the bootstrap once → your shell auto-loads the toolchain → `task up` brings up everything.** The bootstrap even installs Nix/direnv/devenv for you. See the [Glossary](#glossary) for the rest of the vocabulary, and [`docs/architecture.md`](./docs/architecture.md) for diagrams of the whole system.

### Prerequisites

**All platforms**

- **OS**: macOS on **Apple Silicon** (Intel Macs are unsupported — the sim VMs are arm64 and need HVF), or **Linux** (x86_64 or arm64, with KVM).
- **git** — for the `git clone` below (HTTPS works anonymously; add an SSH key to GitHub if you prefer the SSH URL). The one-line installer installs it for you on Linux.
- Roughly **16 GB RAM** and a few GB of free disk for the toolchain + fleet overlays.
- Everything else — Nix, direnv, devenv, and the Node/pnpm/Python/qemu toolchain — is installed by the bootstrap or provided by devenv. **You don't install it by hand.**

**macOS**

- Xcode Command Line Tools (`xcode-select --install`) and Homebrew (the bootstrap uses it to install Docker Desktop); **Docker Desktop must be _running_** — the fleet's iPXE/grub image builds run in containers. The one-line installer handles all three, and waits for the Docker daemon.

**Linux**

- `sudo` access (the bootstrap installs the system virt stack via apt/dnf/pacman — Debian/Ubuntu, Fedora/RHEL, Arch). You also need **docker with the `docker buildx` plugin** — the fleet's iPXE/grub image builds run in containers, and the `docker.io` package alone does not install buildx. The bootstrap installs it.
- **Group membership**: the bootstrap adds you to the `libvirt`, `kvm` and `docker` groups. **Log out and back in, or reboot, before you run `task up`.** A new group is not active in the session that ran the bootstrap. `newgrp libvirt` activates one group in one shell, so it does not fix the stack supervisor.
- **Under a hypervisor**: the fleet needs `/dev/kvm` in the guest. Turn nested virtualization on, or the fleet falls back to slow TCG software emulation. See [`devenv/README.md`](./devenv/README.md#prerequisites).

### From scratch (a fresh machine)

One command does everything below — verify the host, install `git`, Nix, direnv, devenv and the virt stack, clone the repo into `./hydra-os`, and bring the whole stack up:

```bash
curl -fsSL https://raw.githubusercontent.com/Hydra-Host/Hydra-OS/master/install.sh | sh
```

It asks once, up front, before it needs `sudo`, and it prints exactly what it will do. It is idempotent — if a step fails, or Linux asks you to log back in for your new group membership, re-run the same command and it resumes.

> [!NOTE]
> **Expect the first run to take a while.** Building the pinned toolchain is mostly Nix evaluation, which prints nothing on its own for minutes at a time. The installer streams devenv's phase markers (`• Evaluating shell`) and, while those are silent, names the phase it is waiting on every 30 seconds. Set `HYDRAOS_PROGRESS_INTERVAL` to change the interval (`0` disables it) or `HYDRAOS_VERBOSE=1` to see devenv's full output. Later runs reuse the cache and are quick.

> [!WARNING]
> **Clone somewhere your container runtime can read.** Run the command from your home directory, or set `HYDRAOS_DIR` to a path under it. The fleet builds its GRUB and iPXE artifacts in a container and bind-mounts files straight out of the checkout, and runtimes such as Lima and Colima share only your home directory by default, **not `/tmp`**. A checkout under `/tmp` clones and builds fine, then fails minutes later with `/build.sh: Is a directory`.

<details>
<summary><b>Installer options</b>: environment variables, flags, and run logs</summary>
<br>

Tune it with environment variables (or flags, via `| sh -s -- --no-up`):

| Variable                    | Flag            | Default                                                     | What it does                                                         |
| --------------------------- | --------------- | ----------------------------------------------------------- | -------------------------------------------------------------------- |
| `HYDRAOS_REPO_URL`          | `--repo`        | `https://github.com/Hydra-Host/Hydra-OS.git`                | Clone a fork or another remote                                       |
| `HYDRAOS_REPO_REF`          | `--ref`         | the default branch                                          | Clone a branch or tag                                                |
| `HYDRAOS_DIR`               | `--dir`         | `./hydra-os`                                                | Clone somewhere else                                                 |
| `HYDRAOS_NO_UP=1`           | `--no-up`       | unset                                                       | Stop once the environment is ready                                   |
| `HYDRAOS_YES=1`             | `--yes`         | unset                                                       | Never prompt (unattended)                                            |
| `HYDRAOS_LOG`               | `--log`         | `~/.local/state/hydraos-local/logs/install-<timestamp>.log` | Write the run log to another file                                    |
| `HYDRAOS_NO_LOG=1`          | `--no-log`      | unset                                                       | Write no run log                                                     |
| `HYDRAOS_LOG_KEEP`          |                 | `10`                                                        | Number of run logs to keep                                           |
| `HYDRAOS_SSH_KEY`           | `--ssh-key`     | unset                                                       | Use this SSH key for a remote that needs one                         |
| `HYDRAOS_DOCKER_WAIT`       | `--docker-wait` | `180`                                                       | Seconds to wait for Docker to start (macOS)                          |
| `HYDRAOS_STOP_AFTER`        | `--stop-after`  | unset                                                       | Stop after a phase: `deps`, `clone`, `bootstrap`, `path`, or `ready` |
| `HYDRAOS_PROGRESS_INTERVAL` |                 | `30`                                                        | Seconds between progress lines while devenv is silent (`0` disables) |
| `HYDRAOS_VERBOSE=1`         |                 | unset                                                       | Stream devenv's full output                                          |

Each `HYDRAOS_` name also accepts its old `BROKKR_` name, and the installer prints one line naming any old name it read. The `HYDRAOS_` name wins when both are set.

Every run also writes a log to `~/.local/state/hydraos-local/logs/install-<timestamp>.log`, with `latest.log` pointing at the newest and the 10 newest kept. It holds the same narrative plus devenv's **complete** output, including the lines the terminal view filters out, so a run that fails leaves something to attach to a bug report.

The installer stores no credential of its own. Pointing it at a private remote reuses whatever `git` already has — an SSH agent, or a stored HTTPS credential — or `--ssh-key` points it at a passphrase-free key you already hold, which it references and never copies.

</details>

<details>
<summary><b>Prefer to run the steps yourself?</b> Here is exactly what the installer does.</summary>
<br>

> **Already have `task` (go-task) on your PATH?** You don't need to run the bootstrap script by hand — `task up` runs it for you (idempotently; the host bootstrap is the first thing it does). Skip step 2 below: `cd` into the repo so direnv loads the devenv, then run `task setup` (for the SSH key) and `task up`. The script in step 2 is the from-nothing path — it's what installs the devenv toolchain (including `task` itself) on a machine that doesn't have it yet.

```bash
# 1. Clone the repo
git clone https://github.com/Hydra-Host/Hydra-OS.git
cd Hydra-OS

# 2. One-time host bootstrap (idempotent). Installs Nix + direnv + devenv, wires the direnv
#    shell hook, runs `direnv allow`, and installs the OS-level virt stack (libvirt/qemu;
#    Docker Desktop on macOS). Expect one or two sudo prompts.
bash apps/local-sim/provisioning/bootstrap.sh

# 3. Open a fresh shell so the direnv hook loads.
exec $SHELL
#    Linux only: the bootstrap adds you to the libvirt, kvm and docker groups. A new group is not
#    active in this session. Log out and back in, or reboot, then continue. `newgrp libvirt`
#    activates one group in one shell, so it does not fix the stack supervisor.

# 4. Enter the repo — direnv auto-loads the devenv and builds the toolchain (first run is slow,
#    a few minutes; later entries are instant). If direnv says the .envrc is untrusted, run
#    `direnv allow` (the bootstrap normally does this for you).
cd Hydra-OS

# 5. Onboarding (idempotent): creates your SSH key if absent (used for discovery SSH into the
#    sim VMs); in a polyrepo layout it also clones the hub checkout. In this monorepo the hub
#    checkout is *this* repo, so it mostly just makes the key.
task setup

# 6. (Optional) Readiness report — checkout, SSH key, Docker running, group membership.
task doctor

# 7. Bring up the whole stack. The first `task up` installs a one-time scoped passwordless-sudo
#    drop-in (one prompt) for the few privileged sim operations, then brings up everything.
task up
```

</details>

> `task up` is idempotent — re-run it anytime to reconcile a wedged stack. It runs the host bootstrap (a no-op when nothing changed), then `devenv up -d` (detached): native Postgres/Redis/nginx, the hub + spoke, the control center, seed data, and the simulated fleet. The default needs **no internal credentials** — every secret resolves from `secretspec.toml`'s `local` profile. It is not offline, though: a public, Hydra-operated CDN (`brokkr.assets.hydrahost.com`, no account, no token) serves the discovery OS and the OS layers. See [external assets and override knobs](./devenv/README.md#external-assets-and-override-knobs) to point that elsewhere.

**Is it up?** The first `task up` takes several minutes (it builds images and seeds data); later runs are quick. When it finishes you'll see `✓ Stack reconciled.` followed by a line pointing at the control center / hub / spoke. Check health anytime with `task status` (every process should be Running/healthy) — if something is down, just re-run `task up` to reconcile.

### What just came up

| URL / port                        | Service                                                   |
| --------------------------------- | --------------------------------------------------------- |
| **http://localhost:5175**         | **Control center** — web cockpit to drive the whole stack |
| http://localhost:3002             | Control-center API                                        |
| http://localhost:5173             | Hub web (customer SPA)                                    |
| http://localhost:3000             | Hub API                                                   |
| http://localhost:3000/api/swagger | Hub OpenAPI docs (ReDoc at `/api/redoc`)                  |
| :8000 · :9082                     | Spoke (zone controller) HTTP · gRPC                       |
| :5432 · :6379 · :8888             | Postgres · Redis · nginx OS-layer cache                   |

Ports are declared once in `devenv/modules/ports.nix`. By default the control-center web and API bind `127.0.0.1`, so nothing off this box reaches them. The hub API, the admin API, the spoke and the nginx cache bind every interface in every mode. To reach the control center from another device, read [Reaching the stack from another device](#reaching-the-stack-from-another-device) first. Open **http://localhost:5175** and drive everything — process supervision, fleet power/console, the e2e test suite — from the UI. The cockpit is mobile-responsive.

### First-time login

The local stack seeds three accounts in its test organization for capability testing (the seed adds a few more test organizations too). All three use the local-only password `hydraos`.

| Account                   | Role   |
| ------------------------- | ------ |
| `hydraos@hydraos.local`   | Owner  |
| `hydraos-2@hydraos.local` | Admin  |
| `hydraos-1@hydraos.local` | Member |

The **control center** (http://localhost:5175) is the main entry point — power VMs, watch consoles, run the test suite. The **hub web** (http://localhost:5173) is where that login lands for the customer-facing app.

### Day-to-day

```bash
task up            # bring up / reconcile the stack (idempotent)
task status        # one-shot: host stacks + process list + fleet status
task logs          # attach the process-compose TUI (live logs/health; q detaches)
task down          # stop the stack
task reset         # DESTRUCTIVE: down + wipe datastore data + fleet overlays
task purge         # DESTRUCTIVE: reset + this slot's caches and boot artifacts + nginx cache + logs + task db; also stops sibling stacks

# Fleet ops
task sim:node:console NAME=<node>   # tail a node's serial console
task sim:ipmi    -- <node> <cmd>    # ipmitool passthrough (e.g. cpu-1 chassis power on)
task sim:redfish -- <node> <verb>   # Redfish passthrough (e.g. cpu-1 power-on)
```

### Running more than one stack

Every checkout claims a **slot** (0–46) from the host registry on its first `task up`. The slot derives the whole stack: its port block (`20000 + 500 × slot`), its data-plane subnet (`192.168.(200 + slot).0/24`), its node names, and its state directories. A second checkout therefore comes up beside the first with no port edits. Slot 0 keeps the legacy ports listed above. Slots 1 and up get a single-node fleet by default.

```bash
task status         # the host stacks table — every claimed slot and its checkout
task down:others    # stop the sibling stacks, leave this one up
task down:all       # stop every registered stack
task purge:all      # DESTRUCTIVE: wipe every slot's host-global state
task stack:release  # DESTRUCTIVE: tear this checkout's stack down and return its slot
task stack:reslot   # DESTRUCTIVE: tear down this slot so the next task up claims the stack.slot you set
```

`task up` does not stop siblings. It reports them. Mind the reach: `down:others`, `down:all` and `purge:all` act on every registered stack, and `purge` also stops sibling stacks, so they stop other checkouts' work; the two `stack:*` verbs act on this checkout only. For the full slot model see [`devenv/README.md`](./devenv/README.md).

### Driving the control center

The cockpit on :5175 groups its pages into five areas:

| Area              | Pages                                                                                                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Environment**   | The landing **Overview** plus **Stack**, **Datastore**, **Hub**, **Storage**, **Fleet** and **Layers**                                                                                            |
| **Testing**       | **Scenarios** and **Results**                                                                                                                                                                     |
| **Configuration** | A change **Summary**, **Stack knobs**, **Fleet nodes**, **Zones & topology** and **Advanced** — a save there writes your overlay, and a shared panel names the apply that makes the stack read it |
| **Apps**          | Links to the running web UIs                                                                                                                                                                      |
| **Reference**     | The **API docs**, the **Audit log**, the self-hosting guide and the in-app **wiki** (`/wiki`)                                                                                                     |

Two guided walkthroughs start from the header: an orientation tour and a **Guided Deploy** that drives the real controls. A third, operations walkthrough covers the inspection pages.

The same control surface is available to an AI agent over MCP. Registration is automatic — every checkout gets the `hydraos-lab` entry from tracked devenv, with no manual add step. Destructive tools are not registered, or refuse to run, unless you set `LAB_MCP_ALLOW_DESTRUCTIVE=1`, and every mutation lands in the audit log. See [`apps/local-lab-mcp/README.md`](./apps/local-lab-mcp/README.md).

For configuration (override layers, fleet topology, ports), the secrets contract, platform specifics, and troubleshooting, see the operator guide: [`devenv/README.md`](./devenv/README.md).

### Reaching the stack from another device

The `lan.mode` knob decides how this stack is reached. Set it from the control center's **Stack knobs** page, or by hand in `stack.local.nix`.

| `lan.mode`           | Control center binds            | Loopback trusted | Who presents a token                           |
| -------------------- | ------------------------------- | ---------------- | ---------------------------------------------- |
| `loopback` (default) | `127.0.0.1`                     | Yes              | Nobody, except for host exec                   |
| `direct`             | `0.0.0.0`, or `lan.bindAddress` | Yes              | Off-loopback callers, and anyone for host exec |
| `fronted`            | `127.0.0.1`                     | **No**           | Everybody, loopback included                   |

> [!CAUTION]
> **This stack has no TLS and mints no certificate.** Under `direct` the credentials of every caller cross the network in cleartext. Use `direct` only on a network you trust.
>
> **Never expose this stack to the public internet.** It holds a root-equivalent control API over the dev box.

To reach the stack from another device safely, put a terminator of your own in front of it and set `lan.mode = "fronted"`. A terminator dials `127.0.0.1`, so every caller it serves arrives as a loopback peer. `fronted` therefore turns the loopback grant off and makes every caller present a token.

The dev servers also check the `Host` header of each request. An address always passes, and so does `localhost` or any `*.localhost` subdomain. Under `direct` or `fronted`, any other name passes only if `lan.publicHost` names it. A request under an unknown name gets a `403`, so set `lan.publicHost` to the name the browser will use.

`lan.bindAddress` and `lan.publicHost` are different knobs on purpose. The bind address decides what listens, so it takes an IPv4 or IPv6 literal only. A name there resolves to several addresses, one of which the stack then binds twice, so the listeners fail with `EADDRINUSE`. The public host never reaches a socket, so it takes the name. If a checkout sets a name in `lan.bindAddress` today, move it to `lan.publicHost`: the evaluation refuses the name until you do, and it names the knob to move it to.

For the capability model, both tokens, the terminator recipes and the datastore credentials, see [`apps/local-lab/README.md`](./apps/local-lab/README.md#security-posture-read-this).

### Troubleshooting (first run)

| Symptom                                                                    | Fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`bootstrap.sh` failed**                                                  | See [`devenv/README.md`](./devenv/README.md#troubleshooting) → Troubleshooting.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **direnv says the `.envrc` is untrusted**                                  | Run `direnv allow`, then `cd` back in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **`task up` errored or a process is down**                                 | Run `task logs` (live TUI) to see why, then re-run `task up` to reconcile.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| **`task up` stops with `port <n> … is held by another program`**           | A program of your own (commonly a Homebrew or Postgres.app Postgres on 5432, or a Redis on 6379) holds a port this stack needs. The preflight names the port, the holding process and the fix. Stop that program, or move this stack: `BROKKR_PIN_PG_PORT=44000 task up` for one datastore, or `{ ... }: { stack.slot = 1; }` in `devenv.local.nix` for the whole port block (on a checkout that has already claimed a slot, run `task stack:reslot` first).                                          |
| **`task up` fails on a port already in use**                               | A stale `dist/main` is squatting it; the preflight auto-reaps HydraOS-owned orphans, otherwise stop the listener and retry.                                                                                                                                                                                                                                                                                                                                                                           |
| **The fleet fails with `/build.sh: Is a directory` and `exit status 126`** | Your checkout is outside the directories your container runtime shares. The fleet builds its GRUB and iPXE artifacts in a container and bind-mounts files from the checkout; runtimes such as Lima and Colima share only your home directory by default, **not `/tmp`**. When the runtime cannot see the source path it mounts an empty directory in its place, so `bash /build.sh` gets a directory. Clone under your home directory, or add the checkout's path to the runtime's file-sharing list. |
| **Need a clean slate**                                                     | `task reset` wipes datastore data + fleet overlays for a fresh rebuild (destructive). Full list in [`devenv/README.md`](./devenv/README.md#troubleshooting) → Troubleshooting.                                                                                                                                                                                                                                                                                                                        |

> There is no `pnpm setup` / root `docker compose` flow and no root `docker-compose.yml`. Use the devenv environment above for local infra.

## Deploy to Bare Metal

A production deployment has two parts. The **hub** runs on one central machine and is the control plane. A **zone controller** runs in each zone, on site next to the bare metal, with network access to the BMCs and the provisioning network. Postgres and Redis run alongside the hub in every deploy target, or you can point it at your own.

Work through these guides in order for a first deployment:

| Step                                    | Guide                                                                                                                                                                                                | What it covers                                                                                                                                                                                                                              |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Understand the model                 | [Installation overview](https://brokkr.hydrahost.com/docs/installation-overview)                                                                                                                     | How the hub and the per-zone controllers fit together, the configuration contract, and the security posture                                                                                                                                 |
| 2. Size your hosts                      | [System requirements](https://brokkr.hydrahost.com/docs/self-host/system-requirements)                                                                                                               | Host sizing, network prerequisites, and the supported BMC protocol matrix                                                                                                                                                                   |
| 3. Deploy the hub and a zone controller | [Docker Compose](https://brokkr.hydrahost.com/docs/self-host/docker-compose) · [Helm](https://brokkr.hydrahost.com/docs/self-host/helm) · [Nomad](https://brokkr.hydrahost.com/docs/self-host/nomad) | The hub with TLS and real authentication, then a zone controller enrolled with a registration token. The starter files in [`fixtures/`](./fixtures/) run in sim posture with authentication bypassed; the guides show the production setup. |
| 4. Enroll the zone                      | [Create and enroll a zone](https://brokkr.hydrahost.com/docs/zones/create-and-enroll)                                                                                                                | Create a zone, mint a single-use registration token, and enroll the zone controller                                                                                                                                                         |
| 5. Set up the zone's networks           | [Zone network setup](https://brokkr.hydrahost.com/docs/zones/network-setup)                                                                                                                          | A gateway, a DHCP pool, and a management role, all required before servers can commission                                                                                                                                                   |
| 6. Add your servers                     | [Commission your first servers](https://brokkr.hydrahost.com/docs/get-started/first-servers)                                                                                                         | Scan a management subnet, validate BMC credentials, and commission servers into provisionable inventory                                                                                                                                     |

Once it is running:

- [Configuration reference](https://brokkr.hydrahost.com/docs/self-host/configuration-reference): every hub and zone controller setting
- [Upgrades and backups](https://brokkr.hydrahost.com/docs/self-host/upgrades-and-backups): upgrading the hub and zone controllers, and what to back up
- [Observability](https://brokkr.hydrahost.com/docs/self-host/observability): traces, logs, metrics, and the shipped Grafana dashboards
- [High availability](https://brokkr.hydrahost.com/docs/zones/high-availability): running more than one zone controller per zone

For how the zone controller talks to the hardware, see [out-of-band management](https://brokkr.hydrahost.com/docs/infrastructure/out-of-band) (IPMI and Redfish) and [DHCP and PXE](https://brokkr.hydrahost.com/docs/network/dhcp-and-pxe).

> [!TIP]
> Rehearse first. The [sim lab](#try-it-in-the-sim-lab) runs the same hub, zone controller, and boot chain on one machine, and it can commission a few of your real servers before you stand up production.

## Developing HydraOS

### Common commands

| Command                           | Description                                                                             |
| --------------------------------- | --------------------------------------------------------------------------------------- |
| `pnpm dev`                        | Start the hub api + web in dev mode                                                     |
| `pnpm build`                      | Build all apps and packages (Turborepo)                                                 |
| `pnpm lint`                       | Lint all apps and packages                                                              |
| `pnpm format`                     | Format the repo with treefmt (run inside the devenv shell)                              |
| `pnpm typecheck`                  | Type-check all packages (run before committing — the SWC dev build does not type-check) |
| `pnpm test`                       | Run tests (Vitest)                                                                      |
| `pnpm test:affected`              | Run tests for changes since the merge base with `origin/master`                         |
| `pnpm check:affected`             | Check formatting, lint, types and tests for affected files and packages                 |
| `pnpm brokkr <cmd>`               | Run the HydraOS CLI                                                                     |
| `pnpm gen:record`                 | Generate an active-record class                                                         |
| `pnpm --filter api docs:generate` | Generate the public OpenAPI spec and a static HTML page (after `pnpm build`)            |

### Running the apps directly (without the full stack)

When you just want the app processes against datastores you already have running (e.g. via the devenv):

```bash
pnpm dev                         # hub api + web (ports 3000 / 5173)
pnpm --filter zctrl dev          # the spoke gateway (watch)
pnpm --filter live-agent dev     # the device agent (watch)
pnpm brokkr <command>            # run the CLI (tsx apps/cli/src/index.ts)
```

`pnpm dev` does **not** start the zone controller or live-agent — run those per-filter.

### Database

Under the devenv stack, Postgres is a **native devenv service** that `task up` brings up and migrates — you don't provision it by hand. The Prisma scripts in `packages/database` are for schema work against it; `db:init` is the standalone alternative (spins up Postgres in Docker, no devenv). Run them with `pnpm --filter @repo/database <script>`:

| Command             | Description                                             |
| ------------------- | ------------------------------------------------------- |
| `db:init`           | Initialize a standalone PostgreSQL via Docker + migrate |
| `db:generate`       | Generate the Prisma client                              |
| `db:migrate`        | Create and run migrations (development)                 |
| `db:migrate:deploy` | Apply pending migrations (production)                   |
| `db:push`           | Push schema changes without a migration (prototyping)   |
| `db:studio`         | Open Prisma Studio                                      |

The schema is **multi-file** under `packages/database/prisma/models/`. Run `pnpm --filter @repo/database db:generate` after changing it, and update [`packages/database/SCHEMA_DIAGRAM.md`](./packages/database/SCHEMA_DIAGRAM.md) when models/relations change.

### Type-safe API (ts-rest)

End-to-end type safety between the NestJS backend and frontend clients lives in `packages/api-client` ([ts-rest](https://ts-rest.com/)). Contracts are split per domain under `src/contract/`, schemas under `src/schemas/`.

**Server (NestJS controller):**

```typescript
import { Controller } from '@nestjs/common';
import { contract } from '@repo/api-client';
import { TsRestHandler, tsRestHandler } from '@ts-rest/nest';
import { ContextService } from 'src/common/context/context.service';
import { UsersService } from './users.service';

@Controller()
export class UsersController {
  constructor(
    private readonly usersService: UsersService,
    private readonly contextService: ContextService,
  ) {}

  @TsRestHandler(contract.getMe)
  async getMe() {
    return tsRestHandler(contract.getMe, async () => {
      const user = await this.usersService.getAuthenticatedUser(this.contextService.userId);
      return { status: 200 as const, body: user };
    });
  }
}
```

**Client (React + TanStack Query):**

```typescript
import { tsr } from '~/lib/api';

const { data, isLoading } = tsr.getMe.useQuery({ queryKey: ['me'] });
const mutation = tsr.updateUserProfile.useMutation();
```

**Adding an endpoint:**

1. Add the Zod schema to `packages/api-client/src/schemas/<domain>.ts`.
2. Add the route to `src/contract/<domain>.ts` and wire it into the contract index.
3. Implement the `@TsRestHandler` in the controller, then `pnpm build`.

Every endpoint needs a `summary` + `description`, and every schema field a `.describe(...)` — these power the generated OpenAPI docs.

### API documentation

The OpenAPI spec is generated from the shared ts-rest contract:

- Runtime docs UI (hub running): `/api/swagger` and `/api/redoc`
- Offline spec generation: `pnpm --filter api docs:generate` (after `pnpm build`) → `apps/api/openapi/public.json` and `apps/api/openapi/index.html`

`apps/api/src/common/openapi.ts` builds the document; `apps/api/src/scripts/openapi/generate-openapi.ts` produces it without booting Nest; `docs-setup.ts` wires the runtime routes.

### Authentication

Built with [Better Auth](https://www.better-auth.com/) (`packages/auth`): email/password, multi-tenant organizations, and a global `UnifiedIdentityGuard` on the hub.

```typescript
import { signIn, signOut, useSession, requestSignUpCode, completeSignUp } from '@repo/auth/client';

await requestSignUpCode({ email });
await completeSignUp({ email, code, password, firstName, lastName });
await signIn.email({ email, password });
const { data: session } = useSession();
```

```bash
BETTER_AUTH_SECRET="your-secret-key"                 # openssl rand -base64 32
BASE_URL="http://localhost:3000"                    # the hub's public origin (CORS + auth origin)
WEB_BASE_URL="http://localhost:5173"                # the Vite origin of a direct `pnpm dev` run, so the hub trusts it too
```

Organizations can additionally enable OIDC single sign-on against their own identity provider (Okta, Entra, Google, authentik, ...). Owners configure it under Organization settings → SSO — enabling SSO is a data operation, no redeploy. See [`docs/sso.md`](./docs/sso.md).

### Local simulation flag (`LOCAL_SIMULATION_ENABLED`)

The devenv stack sets `LOCAL_SIMULATION_ENABLED=true` and `HH_ENV=dev` for the hub API, because the sim fleet has no real identity provider or mail server. The flag is read in [`apps/api/src/common/local-simulation.ts`](./apps/api/src/common/local-simulation.ts) and does two things:

- **Relaxes authentication.** CSRF origin checks, password policy, email verification, and rate limits are relaxed, and the seeded test users are created.
- **Enables sim-only behavior.** The provision flow skips publishing netplan for sim devices that carry their own netplan override, and the sim seed and token scripts are allowed to run.

To run the hub API by hand against the sim fleet, set both variables: `HH_ENV=dev LOCAL_SIMULATION_ENABLED=true pnpm dev`. The flag is **off by default**.

> [!WARNING]
> The hub refuses to start with this flag when `NODE_ENV=production` or when `HH_ENV` is not in `AUTH_BYPASS_ALLOWED_ENVS` (default `dev`). Never enable it in a shared environment.

### Testing

This project uses [Vitest](https://vitest.dev/) with [SWC](https://swc.rs/) for NestJS decorator support.

```bash
pnpm test                                                # all tests (Turborepo)
pnpm test:affected                                       # branch and working tree
pnpm check:affected --dry                                # preview all four checks
TURBO_SCM_BASE=HEAD pnpm check:affected                  # only local edits, including untracked files
cd apps/api && pnpm test:watch                           # watch mode
cd apps/api && npx vitest run src/path/to/file.spec.ts   # a single file
```

- Unit tests live in `__test__/` folders next to the source they cover, as `*.spec.ts` / `*.test.ts`.
- `check:affected` runs treefmt, lint, type checks and tests. Run `format:affected`, `lint:affected`, `typecheck:affected` or `test:affected` with pnpm for one check. Run treefmt in the devenv shell. It formats changed files and exits with an error if it changes them.
- Turbo includes packages that depend on changed code. Tests excluded from a package's build run only that package's suite. A shared input can select additional suites.
- Use `--committed` to ignore local edits, or `--with-typecheck` to check types too. If Git cannot find the comparison base, the command runs the full graph.
- The zone controller has a composition-root integration suite (`pnpm --filter zctrl test:integration`).
- **Type errors don't surface in `pnpm dev`** (the API runs under SWC with type-checking off). Always run `pnpm typecheck` before committing.

### Adding shadcn/ui components

```bash
cd apps/web
pnpm dlx shadcn@latest add <component-name>
```

## Operations

### Rolling deploys

During a rolling deploy the old and the new build answer behind the same host, so a browser can get `index.html` from one build and request a hashed `/assets/*` file that only the other build has. In production (`NODE_ENV=production`) the hub serves its built SPA so that this version skew heals on its own:

| Response                                                                              | Status | `Cache-Control`                       |
| ------------------------------------------------------------------------------------- | ------ | ------------------------------------- |
| A hashed file under `/assets/`                                                        | 200    | `public, max-age=31536000, immutable` |
| A missing file under `/assets/` (a small JSON body, never `index.html`)               | 404    | `no-store`                            |
| `index.html`, at `/` and as the fallback for client routes like `/servers/123`        | 200    | `no-cache`                            |
| Other files from `public/` (`theme-init.js`, `env-config.js`, `boot-guard.js`, icons) | 200    | `no-cache`                            |

In the browser, `public/boot-guard.js` loads before the entry bundle. When the entry module fails to load, it fetches the entry with `cache: 'reload'` to replace any cached 404, then reloads the page. It does this once per tab, tracked in `sessionStorage`. If the tab has already used that reload, or the fetch fails, it shows "A new version is available." with a Reload button. A lazy route or plugin chunk that fails to load fires `vite:preloadError`, and the same script reloads the page once per tab for it, tracked under a separate key so a boot reload and a chunk reload don't use up each other's.

None of this needs proxy or CDN configuration. These optional settings make the skew window smaller:

- Don't cache 4xx responses at the CDN or reverse proxy, or make it honour the origin's `Cache-Control: no-store`.
- Enable sticky sessions during a rollout, so one browser keeps talking to one build.
- Keep canary instances out of the load balancer until they are promoted, so they take no traffic before the old instances stop.

## Repository Tour

Selected paths:

| Path                                                                 | What lives there                                                                 |
| -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [`apps/api/`](./apps/api/)                                           | NestJS backend (the hub) + serves the web SPA in prod                            |
| [`apps/zctrl/`](./apps/zctrl/)                                       | NestJS spoke gateway (Fastify) — zone-side, gRPC dispatch                        |
| [`apps/live-agent/`](./apps/live-agent/)                             | Device-side agent (package name: `live-agent`)                                   |
| [`apps/cli/`](./apps/cli/)                                           | HydraOS CLI (interactive TUI + one-shot `--json` commands)                       |
| [`apps/web/`](./apps/web/)                                           | Main React SPA (Vite, TanStack Router/Query, shadcn/ui)                          |
| [`apps/local-sim/`](./apps/local-sim/)                               | Local-dev simulator engine (Python): libvirt/qemu fleet + ipmi_sim/sushy BMC sim |
| [`apps/local-lab/`](./apps/local-lab/)                               | Local-dev control-center API (NestJS, :3002)                                     |
| [`apps/local-lab-web/`](./apps/local-lab-web/)                       | Local-dev control-center web (Vite, :5175)                                       |
| [`packages/active-record/`](./packages/active-record/)               | Tenant-scoped active-record pattern over Prisma                                  |
| [`packages/api-client/`](./packages/api-client/)                     | Type-safe API client (ts-rest contracts + client)                                |
| [`packages/auth/`](./packages/auth/)                                 | Better Auth configuration                                                        |
| [`packages/zctrl-agent-protocol/`](./packages/zctrl-agent-protocol/) | Shared Zod schemas for zone controller↔agent operations                          |
| [`packages/crypto/`](./packages/crypto/)                             | Crypto primitives (authenticated DH, AEAD/AAD helpers)                           |
| [`packages/database/`](./packages/database/)                         | Prisma client + schema (multi-file)                                              |
| [`packages/ipam/`](./packages/ipam/)                                 | IP address management models                                                     |
| `packages/plugin-sdk`, `plugin-runtime`, `plugins`, `plugins-config` | Plugin system — see [CONTRIBUTING-PLUGINS.md](./CONTRIBUTING-PLUGINS.md)         |
| [`packages/ui/`](./packages/ui/)                                     | Shared component library (shadcn/ui + custom)                                    |
| [`packages/utils/`](./packages/utils/)                               | Shared utilities and Zod schemas                                                 |
| [`devenv/`](./devenv/), `devenv.nix`, `Taskfile.yml`, `.envrc`       | In-repo local-dev environment (see [Getting Started](#getting-started))          |
| [`apps/docs/`](./apps/docs/)                                         | The documentation site; pages live in `apps/docs/content/`                       |
| [`apps/telegraf-manager/`](./apps/telegraf-manager/)                 | Profiles devices and renders Telegraf hardware-telemetry config                  |
| [`apps/local-lab-mcp/`](./apps/local-lab-mcp/)                       | The `hydraos-lab` MCP server for the local stack                                 |
| [`packages/hub-zctrl-protocol/`](./packages/hub-zctrl-protocol/)     | Shared Zod schemas for the hub↔zone controller BullMQ wire                       |
| [`packages/agent-runtime/`](./packages/agent-runtime/)               | Shared agent runtime: sessions, operation dispatch, result shipping              |
| [`proto/`](./proto/)                                                 | Protobuf definitions for zone controller↔agent gRPC                              |
| [`fixtures/`](./fixtures/)                                           | Starter Docker Compose, Helm, and Nomad definitions in sim posture               |
| `turbo.json`, `pnpm-workspace.yaml`                                  | Turborepo pipeline and pnpm workspace definition                                 |

## Tech Stack

| Layer                 | Technology                                                                 |
| --------------------- | -------------------------------------------------------------------------- |
| **Runtime / tooling** | Node.js 24, pnpm workspaces, Turborepo, devenv/Nix for local-dev           |
| **Backend**           | NestJS 11 — hub on Express, spoke (zone controller) on Fastify             |
| **Frontend**          | React 19, TanStack Router + Query, Vite 8, Tailwind CSS v4, shadcn/ui      |
| **Inter-service**     | BullMQ over Redis (hub↔spoke), gRPC (spoke↔agent), Zod-validated envelopes |
| **API client**        | ts-rest with Zod validation and `@ts-rest/react-query`                     |
| **Database**          | Prisma 7, PostgreSQL                                                       |
| **Auth**              | Better Auth (email/password + multi-tenant organizations)                  |
| **Testing**           | Vitest with SWC                                                            |

## Glossary

| Term                     | What it is                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------- |
| **Nix**                  | Reproducible package manager; pins the exact toolchain per repo.                   |
| **devenv**               | Declares this repo's environment (`devenv.nix` + `devenv/modules/*.nix`).          |
| **direnv**               | Auto-loads the devenv when you `cd` in (via the committed `.envrc`).               |
| **process-compose**      | Supervises the running stack; backs `task logs` / `task status`.                   |
| **Taskfile**             | The lifecycle verbs (`task up`, `task down`, `task sim:*`) in `Taskfile.yml`.      |
| **hub / spoke / agent**  | The product: customer backend / zone gateway / device agent.                       |
| **fleet**                | The simulated libvirt/qemu device VMs (`apps/local-sim`).                          |
| **ipmi_sim / sushy**     | Simulated BMCs — IPMI (OpenIPMI `ipmi_sim`) / Redfish (`sushy`).                   |
| **control center**       | The local-dev web cockpit (`apps/local-lab` + `apps/local-lab-web`).               |
| **secretspec / profile** | The secrets contract (`secretspec.toml`); `local` (hermetic) vs `dev` / `stg`.     |
| **polyrepo seam**        | `config.polyrepo.hub.path` — where the hub checkout lives (defaults to this repo). |

## Contributing

Contributions are welcome. HydraOS is developed in the open on **GitHub** — fork
the repository, create a branch, and open a pull request against the default
branch:

```bash
git clone https://github.com/<your-fork>/Hydra-OS.git
cd Hydra-OS
git checkout -b my-change
# make your changes, then push your branch and open a Pull Request
```

Commits follow **Conventional Commits**: an allowed type, a header of at most 100 characters, and a subject that is not sentence, start, pascal, or upper case. A commitlint commit-msg hook enforces it.

- **Workflow and conventions:** [CONTRIBUTING.md](./CONTRIBUTING.md) for the full contribution workflow and build/test conventions
- **Plugins:** [CONTRIBUTING-PLUGINS.md](./CONTRIBUTING-PLUGINS.md) for plugin development
- **Conduct:** [Code of Conduct](./CODE_OF_CONDUCT.md)
- **Security:** report security issues privately via [SECURITY.md](./SECURITY.md) — do not open a public issue for vulnerabilities

## License

HydraOS is licensed under the [Apache License 2.0](./LICENSE). Every app and package in this
repository ships under that license. Proprietary components of the Hydra Host managed edition are
not part of this distribution. See [LICENSING.md](./LICENSING.md) for per-package details, and
[`packages/crypto/NOTICE`](./packages/crypto/NOTICE) for the export-control posture of the
cryptography package (ECCN 5D002).

## Useful Links

- [NestJS](https://docs.nestjs.com/) · [TanStack Router](https://tanstack.com/router/latest) · [TanStack Query](https://tanstack.com/query/latest)
- [ts-rest](https://ts-rest.com/) · [Prisma](https://www.prisma.io/docs/) · [Better Auth](https://www.better-auth.com/docs/)
- [shadcn/ui](https://ui.shadcn.com/) · [Tailwind CSS](https://tailwindcss.com/) · [Turborepo](https://turborepo.dev/)
