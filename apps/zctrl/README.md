# Zone controller — the spoke gateway

NestJS app that is a **line-for-line TypeScript port of the Python zone controller (`bridge-api`)** — the spoke side of the hub-and-spoke architecture. It runs in each zone, consumes `saga.run` jobs from the hub over BullMQ, dispatches operations to devices over gRPC, and writes results back to the shared `results:inbox`. Domain subtrees under `src/` (`provision`, `collection`, `deprovision`, `power-ops`, `device-health-check`, `saga-framework`, `snmp`, `tftp`, `redfish`, `ipxe`, etc.) mirror the Python package layout.

> For the repo-wide architecture and bring-up see the repo-root `README.md`. For the device-side agent see `../live-agent`. The hub side is `apps/api`.

## Running it

```bash
pnpm --filter zctrl dev    # swc watch, restarts on change
```

- **HTTP adapter**: the zone controller runs on **Fastify** (`NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter())` in `src/main.ts`), unlike the hub's default Express adapter.
- **Default port**: `8080` (`DEFAULT_PORT` in `src/core/listen-target.ts`), overridable via `PORT`. Port parsing matches Python `int()` semantics (rejects floats, accepts PEP-515 underscores) for parity with the Python zone controller's `bridge/config/core.py`.
- **Bind host**: defaults to loopback (`127.0.0.1`) (`DEFAULT_HOST` in `src/core/listen-target.ts`), in the container too — the image fails safe and is not reachable off-box unless an operator opts in by setting `HOST` (e.g. `0.0.0.0` behind the management network) or maps the port on the host loopback (see security posture).

## Security posture (read this)

The zone controller's REST surface is **unauthenticated**. There is no HTTP auth layer in front of it: `app.module.ts` registers no `APP_GUARD`, and the controllers carry no `@UseGuards`. Any client that can reach the listening socket can call **every** endpoint of **every** controller wired into `AppModule` (`src/app.module.ts` is the source of truth). The full set today:

- `/admin/crons` — inspect scheduled-job state, read-only (`src/admin/crons.controller.ts`).
- `/api/status` — zone controller status and configuration (`src/zctrl-status/zctrl-status.controller.ts`).
- `/api/health` — health/readiness (`src/zctrl-status/health.controller.ts`).
- `/api/monitoring/*` — SNMP, ICMP and Prometheus metrics, and the credential routes telegraf-manager reads (`src/monitoring/**`).
- `/api/discovery`, `/api/discovery/:arch/:filename`, `/api/discovery/:flavor/:arch/:filename` — discovery boot artifacts (`src/download/discovery.controller.ts`).
- `/api/discovery/inventory` — read-only per-arch presence/size/mtime of the required discovery files (TS-only; no secrets, relative paths only) (`src/download/discovery.controller.ts`).
- `/api/grub` — GRUB config (`src/download/grub.controller.ts`).
- `/api/initrd`, `/api/initrd/:buildName` — initrd build artifacts (`src/initrd/initrd.controller.ts`).
- `/api/chain` — iPXE chain content (`src/ipxe/ipxe.controller.ts`).
- `/api/chain-unreachable` — iPXE reports that it gave up chainloading (`src/ipxe/ipxe.controller.ts`).
- `/api/boot-readiness` — boot diagnostic findings (`src/diagnostics/boot-readiness.controller.ts`).
- `/apispec.json`, `/docs`, `/docs/swagger`, `/docs/redoc` — OpenAPI spec and API docs (`src/docs/docs.controller.ts`; enabled by default, set `DOCS_ENABLED=false` to turn them off. The managed zone job sets it).

Several of these (discovery, grub, initrd, chain) serve boot artifacts and iPXE chain content — they are part of the bare-metal provisioning control surface, not just observability. The list above reflects the controllers registered at the time of writing; treat `app.module.ts` as authoritative if it has since changed.

Mutual-TLS / certificate auth (described in `assets/docs/api-description.md`) is terminated upstream by the zone trust chain, **not** by this process — it does not authenticate the local REST surface above.

Mitigations, in order:

- **It binds loopback (`127.0.0.1`) by default — including in the container** (`resolveListenHost()` returns `DEFAULT_HOST` when `HOST` is unset/empty; `entrypoint.sh` does not override it), so neither a bare `node dist/main.js` nor the unmodified image is reachable off-box. This is deliberate: the artifact fails safe and never defaults to all-interfaces, so a missing/misconfigured network boundary cannot silently expose the fleet-control surface.
- **Off-box reach is an explicit operator opt-in, not a default.** When an off-box HTTP consumer needs it (e.g. a **remote Prometheus scrape of `POST /api/monitoring/prometheus/metrics`**), either set `HOST=0.0.0.0` (or a specific management-interface address — prefer the narrowest bind) in the deploy contract, or keep the loopback bind and map the port on the host loopback (`-p 127.0.0.1:8080:8080`) and reach it via that interface. Do this **only** behind the firewalled/isolated management network below. The gRPC path is separate — it has its own `GRPC_INTERNAL_HOST` (`packages/agent-channel-server/src/gateway/grpc.config.ts`).
- **Firewall the REST port** (`8080` by default) so only the management network / hub and trusted scrapers can reach it. Treat reachability to this surface as equivalent to control over the zone's bare-metal fleet (power, provisioning, OOB).

Keep it on a **trusted, firewalled management network** — any all-interfaces bind you opt into assumes exactly that boundary.

The per-device initrd and iPXE custom script routes hand out a device credential, so each answer passes two checks that default to enforce. `BRIDGE_DEVICE_BINDING_MODE` requires the caller address to match the device's DHCP lease or netplan. The chain routes (`/api/chain`, `/api/chain-unreachable`) check the same binding before they write: an unbound caller gets 403 on `/api/chain` (a device with an installed OS still gets its disk boot script) and no write on the give-up beacon. `HYDRAOS_BOOT_INTENT_MODE` requires a live boot intent that the hub wrote on the device record. Setting either to `observe` logs `WOULD REFUSE` lines and still serves; it is the escape hatch for an upgrade, not a steady state. Upgrade the hub first so it writes boot intents, run the zones in `observe`, review the `WOULD REFUSE` lines, then set both to `enforce`.

### In-process DNS server (hub-atom controlled)

The DNS server (`src/dns/`) runs in-process and is **configured entirely by the hub**: the zone-global `{zone}:config:dns` atom carries enablement, upstream resolvers, TTL/cache tuning, and TCP limits (per-prefix `prefix:{id}:config:dns` atoms override upstreams). There are no `DNS_*` env vars; with no atom (or `enabled=false` in it) the server is off. When enabled, it binds UDP+TCP `:53` (TCP is always on alongside UDP) on the **atom-served interface IPs**, derived from hub-published DHCP config atoms via `getAtomServedIps` (`composition/atom-served-ips-holder.ts`), re-derived each reconcile. DHCP is scoped to the same atom-served set but filters by NIC _name_ (`servedInterfaceNames`), so on a NIC holding both an atom-subnet IP and an off-subnet one DHCP binds a reply socket per address while DNS binds only the served IP — harmless, since a reply socket takes no `'message'` handler and `socketFor` only selects one whose CIDR holds the target. This includes data-plane bridge interfaces (`br-*`) when their IP falls inside an atom-configured subnet. There is no interface pin (`DHCP_DNS_IFACE` is gone) and no name-classifier bind set; with no DHCP atoms the server binds nothing (hub-authoritative, coupled to DHCP). DNS answers independently on all zone controllers (active-active, no leader gate); only DHCP is leader-gated.

Owned names (`brokkr.lan`, `<hostname>.lan`) answer **per-ingress**: each listener returns its own listening IP — the IP the query arrived on — as the single A record, so a client always gets a server address reachable on its own subnet. The socket binding encodes the subnet, so there are no per-subnet zones or views. The legacy `alt-brokkr.lan` record for the secondary zone controller is deprecated and deliberately not served (NXDOMAIN under the owned domain); provisioned hosts carry it in `/etc/hosts` from the host-manager playbooks, and resolver redundancy comes from DHCP advertising a second DNS server instead. The DNS, TFTP, boot-DHCP (`:4011`) and unicast or relayed DHCP (`:67`) services answer only loopback, private (RFC1918) and atom-served device-network sources (including relayed subnets, and relay agent addresses); a request from any other source is dropped, judged by the packet source alone, with one warn log per source per minute carrying the source IP (`isDeviceNetworkSource` in `common/device-network-source.ts`). On `:67` and `:4011` DHCP then applies the narrower check of "Relayed traffic" below, which also drops a private source outside every served subnet. DNS also admits the prefixes that serve DNS; TFTP and DHCP follow the DHCP-served set only, so a public provisioning subnet must have DHCP enabled (including PROXY mode) to boot through the zone controller. As with the REST port, **firewall `:53`** so only the provisioning LAN can reach it.

The deployment assumption is that zone controller interfaces sit on an **isolated provisioning L2 segment**; startup logs a warning for any bound IP outside RFC1918 so an unexpected bind is visible. Recursion remains source-gated regardless.

## Agent session integrity

A device agent session belongs to one boot of one device. The token of the session carries three values that the zone controller checks, and the hub can end the token from outside.

- **Boot ID**: the boot that the token was minted for. Work goes only to a session of the present boot.
- **Peer address**: the address of the device at mint time. `OpenSession` and `RenewToken` refuse a caller from another address.
- **Plan ID of the boot intent**: when the device record carries a live `bootIntent`, work goes only to a session of the boot that started that plan. With no intent, or an intent past `notAfter`, only the boot ID decides.

The live check of the provision, commission and deprovision sagas asks the dispatcher before it keeps a running live OS. If the dispatcher refuses the session, the check reports `session_refused` and the saga boots the device again.

A result belongs to the session that received the work. The dispatch metadata in Redis holds the session ID, boot ID and peer address, so each zone controller of the zone can compare them with the caller of `ReportResult`.

### Settings

| Setting                             | Default   | Meaning                                                                                                                   |
| ----------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_AUTH_SESSION_INTEGRITY_MODE` | `enforce` | `enforce` refuses and logs `REFUSED`. `observe` logs `WOULD REFUSE` and refuses nothing. Set `observe` for one zone only. |
| `AGENT_AUTH_DEVICE_MAX_LIFETIME_S`  | `604800`  | Absolute lifetime of a device token in seconds. A TTL slide does not extend it.                                           |
| `AGENT_AUTH_SESSION_RECHECK_S`      | `30`      | Interval at which an open session re-reads the state of its token.                                                        |
| `AGENT_AUTH_ALLOW_UNBOUND_SESSIONS` | `true`    | Only `false` stops dispatch to a session whose token has no boot ID.                                                      |

### Refusal reasons

Each refusal logs `REFUSED reason=<reason> ...` in `enforce` and `WOULD REFUSE reason=<reason> ...` in `observe`.

| Reason                  | Written by                                                                                                                                   |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `token_lifetime`        | token verify and reuse, and the recheck timer of an open session                                                                             |
| `peer_mismatch`         | `OpenSession` and `RenewToken`                                                                                                               |
| `boot_mismatch`         | the dispatcher, when no open session has the present boot and, with a live boot intent, the plan ID of that intent, or when the lookup fails |
| `unbound_session`       | `OpenSession` and the dispatcher, for a token with no boot ID                                                                                |
| `work_session_mismatch` | `ReportResult`, `ReportProgress` and `ReportPartialResult`                                                                                   |
| `meta_lookup_failed`    | the same three RPCs, when the dispatch metadata cannot be read                                                                               |
| `meta_device_empty`     | the same three RPCs, when the metadata names no device                                                                                       |
| `token_gone`            | the dispatcher, the recheck timer and token rotation                                                                                         |

### Tokens with no binding

Three paths give a token with no boot ID, peer address or plan ID: a token from before this change, the image with an embedded token (`AGENT_AUTH_BOOTSTRAP_ENABLED=false`), and a TTL slide by a zone controller of an older build. Such a session keeps working while `AGENT_AUTH_ALLOW_UNBOUND_SESSIONS` is `true`, and each dispatch logs `WOULD REFUSE reason=unbound_session`.

Set `AGENT_AUTH_ALLOW_UNBOUND_SESSIONS=false` for a zone only after each zone controller of the zone runs this build and the count of `WOULD REFUSE reason=unbound_session` lines for real boots is zero.

### How a token ends

- The absolute lifetime ends a device token whatever its TTL slides do.
- A rotate at a new boot ends the sessions of the old token in `enforce`.
- `agent_revoke` ends the token from the hub. The hub enqueues it at each deprovision end, at decommission, and from the staff action with the permission `device-agent:revoke`. The payload names one device or the whole zone.

### How a revoke reaches each zone

A revoke writes a revocation time under `agent-token:revoked-at:`, deletes the token and cancels the sessions that its own process holds. A zone runs several zone controller processes and each holds its own sessions. The recheck timer of each process reads the revocation time and the token, and ends a session that is older than the revocation. The timer reads one of four token states:

- `live`: the token is valid. The session stays open.
- `gone`: no token exists. The session ends in `enforce`.
- `expired`: the absolute lifetime has passed. The session ends in `enforce`.
- `revoked`: a revocation time is newer than the session. The session ends in each mode.

### The staff action

A `202` from the staff action means that the job is enqueued, not that the revoke ran. The job log of the plan ID shows the step result, or `Unknown saga workflow` from a zone controller of an older build.

```mermaid
sequenceDiagram
  participant H as Hub
  participant Z as Zone controller
  participant A as Device agent
  H->>Z: device record with bootIntent (planId, notAfter)
  A->>Z: image request
  Z-->>A: bootstrap token (bootId, peerIp, planId)
  A->>Z: RenewToken (bootstrap)
  Z-->>A: device token of the same boot
  A->>Z: OpenSession
  Z->>Z: compare peer address, store bootId and sessionId
  Z->>A: WorkRequest to the session of the present boot
  Z->>Z: dispatch meta (session_id, boot_id, peer_ip)
  A->>Z: ReportResult
  Z->>Z: compare caller boot and address with the meta
  H->>Z: agent_revoke
  Z->>Z: write revocation time, delete token, cancel local sessions
  Z->>Z: each process: recheck timer reads the revocation time
  Z--xA: stream ends
```

## DHCP + config source

The DHCP server (`src/dhcp/`) is **driven entirely by the hub — there are no `DHCP_*` env vars.** Per-prefix `prefix:{id}:config:dhcp` atoms (SCAN-discovered from Redis — derived hub-side in `apps/api/src/zctrl/`) are the sole source of DHCP service policy: the engine is built from atoms (`dhcp-atom-mapper.ts` → `DhcpEngine.fromSubnets`), hot-swaps on atom change, and tears down when no atoms are present. There is no env-derived bootstrap config and no single-subnet fallback — no atoms means no DHCP (and no DNS) on that subnet.

- **Runtime tuning** (leader-poll, lease-prune, decline-backoff) comes from the zone-global `{zone}:config:dhcp` ops atom, derived from the hub's zone service-tuning settings; built-in defaults (2s/60s/600s) apply until it arrives. Lease persistence is always Redis (keyed `dhcp:lease:{ip}`) — there is no in-memory-only mode.
- **Required**: `BROKKR_ZONE_ID` (the zone UUID) must be set and non-empty. The DHCP config-atom SCAN (`prefix:*:config:dhcp`) is scoped to this zone **only** by this Redis key prefix, so the zone controller **refuses to start** (`bindDhcpHoldersForOrchestrator` throws) when it is unset — an empty prefix would scan every zone's atoms on a shared Redis (cross-zone config bleed).

**Lease timers:** DHCP leases default to 600 seconds with renewal timers at T1 = 25% and T2 = 50% of the lease. A REQUEST for an address the zone controller still assigns renews the full lease. The lease time is always the subnet's: option 51 of a request is ignored. An OFFER holds its address in memory for 60 seconds for the MAC it went to, and a DISCOVER writes nothing to the lease store: it is written when the zone controller ACKs a REQUEST, or when an accepted RELEASE stores the released binding with no expiry. An ACK is stored only for the MAC that was offered the address or already holds it: a SELECTING REQUEST without that offer, and a RENEWING REQUEST for an address the MAC holds no lease of, get a NAK. A RENEWING REQUEST counts only from the client's own address (or a configured relay: the `relayAgentIp` of a subnet that the zone controller serves, which also covers a relay that names the client link by link selection). A RELEASE counts only when its IP source is the lease address (or a configured relay), and a DECLINE only from the MAC that holds the offer or the lease of that address, sent from 0.0.0.0, from that address or through the relay. An INIT-REBOOT REQUEST is answered only when the MAC holds a lease record or reservation in the subnet, for that address or for the address it was offered, and only from 0.0.0.0, from that address or through the relay. Offers and the leases the old engine commits while the new one hydrates survive a DHCP config hot-swap.

**Relayed traffic:** a relayed packet (giaddr set) is served only when its giaddr is the `relayAgentIp` of a served subnet and the packet was sent by that address, so the relay must send from its relay agent address (a relay that sends from another interface needs its source interface set to that address), and a subnet without a configured relay gets no relayed leases until the relay address is set on the prefix in IPAM. A giaddr of 255.255.255.255 counts as set, so a DHCPINFORM that carries it is dropped as `relay-not-configured` and is not answered. A packet that fails the check is dropped and logged, once a minute per reason and source and at most 20 lines a minute for each reason, with the giaddr and the source. A direct packet is dropped when its source is neither 0.0.0.0 nor inside a served subnet, so a client whose address is in a prefix that the zone controller no longer serves gets no NAK to its renewal and keeps that address until its lease runs out. A direct DISCOVER, or a direct REQUEST that asks for an address (option 50), is dropped on port 67 when it carries a ciaddr. On a NIC with an AF_PACKET socket, a direct packet sent to 255.255.255.255 is also dropped when its Ethernet source is not the client hardware address (chaddr) it carries, whatever its destination Ethernet address. Each drop of these checks is counted in `brokkr.dhcp.messages` as type `dropped_source`, by reason (`relay-not-configured`, `relay-source-mismatch`, `source-outside-served`, `unexpected-ciaddr`, `ethernet-source`), and each reason has its own log budget.

### Active-passive HA (leader-elected hot-standby)

Every zone controller in a zone that has at least one live atom binds the DHCP sockets, but **only the leader answers DHCP** (with no atoms a zone controller binds nothing at all — see above); DNS answers independently on all zone controllers (read-only resolution has no split-brain risk): the packet path is gated on `isLeader() && hydrated` (`dhcp-manager.service.ts`), and a non-leader drops silently and clears its in-RAM lease state (the socket stays bound). Failover is a leader change — the new leader hydrates leases from the shared Redis store (keyed `dhcp:lease:{ip}`) and starts answering; the old leader stops. A single VRRP **VIP floats to the leader** (hub side in `apps/api/src/zctrl/vrrp/`, zone controller side in `src/vrrp/`), so DHCP/DNS/TFTP clients keep a stable server address across failover without re-learning one.

This is deliberately **not** active-active. A single DHCP authority per subnet avoids split-brain lease allocation (two servers handing out overlapping addresses from the same pool); the shared Redis lease store plus the VIP give continuity without the servers coordinating allocations in real time. The tradeoff — all client traffic lands on one zone controller at a time — is acceptable because provisioning DHCP/DNS load is low and bursty, and lease correctness matters more than horizontal spread.

## iPXE chainload & TLS trust

The iPXE binaries the zone controller serves embed a chainload script (`boot/ipxe/autoexec-chainload.ipxe`) that brings up the NIC and then `chain`s to `${CHAIN_BASE_URL}/api/chain`, handing the boot decision to the spoke (which renders the kernel/initrd/cmdline server-side). `CHAIN_BASE_URL` is baked at **image build** (`ARG CHAIN_BASE_URL` in `Dockerfile`), not a runtime env:

- **Default `https://brokkr.lan`** — the nginx `:443` front door. The zone controller API binds loopback (`127.0.0.1:8080`), so `:443` (nginx terminates TLS and reverse-proxies `/api/chain` to the zone controller) is the only externally reachable path; a device chaining to `:8080` directly is refused.
- **The local sim overrides it** with a plaintext `http://<gateway>:<port>` endpoint (`apps/local-sim/scripts/local/ipxe_build.py` passes `--build-arg CHAIN_BASE_URL=…`) because the sim has no TLS terminator. It always passes the arg explicitly rather than inheriting the (https) Dockerfile default.
- **The image records the baked URL** in `/opt/brokkr/ipxe-builds/.chain-stamp.json`. At startup the zone controller compares its host with the `BRIDGE_URL` host: it reports PXE-109 when they differ and PXE-108 when the stamp is missing.
- **The boot banner and the give-up beacon use the same baked URL.** The script prints `Chain URL: ${CHAIN_BASE_URL}/api/chain` and, after `max_attempts` failed chainloads, beacons to `${CHAIN_BASE_URL}/api/chain-unreachable`; neither reads the lease's `next-server`, which on a shared segment can name another DHCP server entirely. Binaries baked before this change still beacon to `next-server` — rebake (`ipxe_build.py`, or the image build) after upgrading.

### Trusting the zone CA (no committed PEMs)

Because the chain is HTTPS, iPXE must validate nginx's `:443` cert. iPXE's trust store is **SHA-256(DER) fingerprints of trusted root CAs, computed at build time from the certs handed to `TRUST=`** — plus the upstream iPXE.org root, which the `overlay/crypto/rootcert.c` overlay always prepends so the `ca.ipxe.org` cross-sign lookup the phone-home path relies on keeps working. The build derives `TRUST=` from the `apps/zctrl/ca/` directory (next section), so the embedded fingerprints track whatever CAs a deployment drops there: hosted CI stages the Hydra/Brokkr roots for all three envs (one image is deployed across dev/stg/prod, so a single binary must validate whichever env's cert it meets); self-hosters stage their own root. Nothing is committed — the directory is gitignored and the binary carries only 32-byte fingerprints, so a CA rotation is "replace the cert, rebuild". nginx presents the full chain (`leaf → Brokkr Intermediate CA → self-signed Brokkr Root CA`), so iPXE's top-of-chain fingerprint check lands on the root.

### Zone controller HTTPS with your own CA (self-hosting)

Every trust surface the zone controller ships is fed from one directory: drop PEM CA certs (`*.crt`/`*.pem`, gitignored) into `apps/zctrl/ca/` and the image build threads them everywhere they need to be — no Dockerfile edits, no fingerprint regeneration:

| Surface                       | What the build does                                                                                                                                                                            |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| iPXE binaries                 | Folds each cert into `TRUST=`, so chainloading validates your `:443` chain                                                                                                                     |
| `brokkr-live` initrd          | Installs them into the initrd trust store (applied by `init-bottom/trust` at boot) and merges them into `/etc/ssl/certs/brokkr-ca.crt`, the `--cacert` bundle the early-boot rootfs fetch uses |
| Zone controller runtime image | Installs them into `/usr/local/share/ca-certificates/` + `update-ca-certificates`                                                                                                              |

The device-side agent needs no extra step: it reads the system CA bundle (`tls.ca_bundle_path` in `agent.yaml`), which the initrd trust store feeds.

End to end:

1. Create a root CA (or use your org's existing one):

   ```bash
   openssl req -x509 -newkey rsa:4096 -sha256 -days 3650 -nodes \
     -keyout brokkr-root-ca.key -out brokkr-root-ca.crt -subj "/CN=Brokkr Root CA"
   ```

2. Issue the `:443` server cert for your zone controller hostname from that CA (SAN must cover the name devices chain to) and install cert + key in the nginx front door.
3. Copy `brokkr-root-ca.crt` into `apps/zctrl/ca/` (the key stays wherever you keep keys — only the public cert goes here).
4. Build with your chain URL: `docker build --build-arg CHAIN_BASE_URL=https://<zone-controller-host> -f apps/zctrl/Dockerfile .`

**Upgrading from an earlier release.** The CA directory was `apps/bridge/ca/`. Before the next image build, move its `*.crt` files (and any `*.pem` files) to `apps/zctrl/ca/`. The build passes on an empty directory, so a missed move gives an image without your CA, and devices then cannot validate the HTTPS boot chain.

Skipping HTTPS entirely is also supported: leave `apps/zctrl/ca/` empty and build with a plaintext `CHAIN_BASE_URL=http://<zone-controller-host>:8080` (the local sim's default posture). That trades chainload integrity for zero cert management — reasonable only on an isolated provisioning network.

## Layout & lifecycle notes

- **Startup orchestrator**: the two-phase `StartupOrchestrator` (`runStartup`) runs before HTTP binds, gated by `BRIDGE_ORCHESTRATOR_ENABLED` (tri-state): `true` runs the orchestrator; `false` enters degraded HTTP-only mode and skips it; unset/unrecognized throws `OrchestratorGateUnsetError` and never binds HTTP. It owns only the **ordered startup tasks** (`registerStartupTasks` in `startup/startup-services.ts`); the long-lived **daemons** (leader-election, BullMQ, gRPC, SNMP, TFTP, cron, telegraf, topology-broadcaster) are Nest lifecycle modules wired in `app.module.ts`.
- **Shutdown**: the SIGTERM/SIGINT handlers in `src/startup/start-server.ts` are the sole owner of the shutdown path; `app.enableShutdownHooks()` is deliberately not called. Exit is not automatic: the process only ends once every daemon has released its handles, so each holder must be closed on its own stop path. `main.ts` arms two unref'd timers after the last shutdown `await` — a 2s handle dump (`shutdown-probe:`) and a 5s force-exit (`shutdown-watchdog:`, exit code 0). Either line in the logs means a holder leaked; the dump names it (Redis clients are labelled `redis:<owner>`).
- **Handle-leak regression case**: `src/__test__/composition-root-integration.test.ts` carries an opt-in case that `init()`s and `close()`s the real `AppModule` and diffs `process.getActiveResourcesInfo()`. It is skipped unless `BRIDGE_HANDLE_LEAK_TEST=1` because it starts every daemon for real — point `BROKKR_ZONE_ID` at a throwaway zone, never a zone with live zone controllers (it takes the leader key and consumes that zone's BullMQ queues).
- **Scripts**: `pnpm --filter zctrl dev` (watch), `build`, `test`, `test:integration` (composition-root), `typecheck`.
- **Note**: `pnpm dev` / `pnpm dev:main` at the repo root do not start the zone controller — run it explicitly per-filter.

## Local-sim runbook: deterministic device-lock loss

This destructive run verifies that lock loss during a reprovision step moves the BullMQ job to delayed without burning either the BullMQ or saga-step attempt, avoids saga recovery, and resumes on the other zone controller. It is local-sim-only and assumes one sim device is already provisioned with an open deployment.

### Topology and fixed timing

Add this to the gitignored `stack.local.nix`, then reconcile the stack:

```nix
{ ... }: {
  fleet.zones."sim-zone".bridges = 2;
  stackOverrides.spoke = {
    DEVICE_LOCK_TIMEOUT_SECONDS = "60";
    DEVICE_LOCK_RENEW_INTERVAL_SECONDS = "20";
  };
}
```

```bash
set -euo pipefail
task up
curl -fsS http://127.0.0.1:3002/api/services \
  | jq '[.[] | select(.id == "spoke" or .id == "spoke-1") | {id, running, ready}]'
```

Both `spoke` and `spoke-1` must report `running: true` and `ready: true`. They have distinct HTTP/gRPC ports and hostnames, but the same zone UUID, Redis prefix, lifecycle queue, and device lock namespace.

### Select an open deployment and start reprovision

Run from the repository root in the devenv shell. Authenticate the CLI once with the seeded local account (`hydraos@hydraos.local` / `hydraos`):

```bash
set -euo pipefail
pnpm brokkr env use local
pnpm brokkr login

export BRIDGE_REDIS_URL="${BRIDGE_REDIS_URL:-redis://127.0.0.1:6379}"
export LOCAL_SIMULATION_ENABLED=true
export LOCK_TIMEOUT_SECONDS=60

read -r DEVICE_ID ZONE_ID DEPLOYMENT_ID OS_SLUG SSH_KEY_ID <<<"$(
  psql "$HUB_DATABASE_URL" -At -F ' ' -c '
    SELECT d.id, d."zoneId", dep.id, l.slug, dk."sshKeyId"
    FROM "Deployment" dep
    JOIN "Server" s ON s.id = dep."serverId"
    JOIN "Device" d ON d.id = s."deviceId"
    JOIN "Layer" l ON l.id = dep."baseLayerId"
    JOIN LATERAL (
      SELECT "sshKeyId"
      FROM "DeploymentSshKeys"
      WHERE "deploymentId" = dep.id
      ORDER BY "sshKeyId"
      LIMIT 1
    ) dk ON true
    WHERE dep."endDate" IS NULL
    ORDER BY dep."createdAt" DESC
    LIMIT 1
  '
)"
test -n "$SSH_KEY_ID"

DEVICE_RECORD_KEY="$ZONE_ID:device:$DEVICE_ID:device_record"
OLD_PLAN_ID="$(redis-cli -u "$BRIDGE_REDIS_URL" --raw GET "$DEVICE_RECORD_KEY" \
  | jq -r '.value.last_job_id // .last_job_id // empty')"

pnpm brokkr deployments:reprovision "$DEPLOYMENT_ID" \
  --name lock-loss-repro \
  --os "$OS_SLUG" \
  --ssh-keys "$SSH_KEY_ID" \
  --force \
  --json | tee /tmp/lock-loss-reprovision-response.json

while :; do
  PLAN_ID="$(redis-cli -u "$BRIDGE_REDIS_URL" --raw GET "$DEVICE_RECORD_KEY" \
    | jq -r '.value.last_job_id // .last_job_id // empty')"
  if test -n "$PLAN_ID" && test "$PLAN_ID" != "$OLD_PLAN_ID"; then break; fi
  sleep 2
done

PLAN_KEY="$ZONE_ID:bridge:jobs:plan:$PLAN_ID"
BULL_JOB_ID="$DEVICE_ID-provision-$PLAN_ID"
BULL_JOB_KEY="$ZONE_ID:lifecycle:$BULL_JOB_ID"
DELAYED_KEY="$ZONE_ID:lifecycle:delayed"
LOG_DIR="$(dirname "$(ls -t /tmp/devenv-*/processes/logs/spoke.stdout.log | sed -n '1p')")"

while :; do
  FIRST_LOG="$(rg -l "Starting saga .*${PLAN_ID}" "$LOG_DIR"/spoke*.stdout.log | sed -n '1p' || true)"
  if test -n "$FIRST_LOG"; then break; fi
  sleep 2
done
FIRST_ZCTRL="$(basename "$FIRST_LOG" .stdout.log)"
printf 'plan=%s device=%s first_zctrl=%s\n' "$PLAN_ID" "$DEVICE_ID" "$FIRST_ZCTRL"
```

### Inject during the long-running step

Wait specifically for `deploy_os`; injecting while it is `running` proves lock loss does not turn the in-flight operation into a normal step failure:

```bash
set -euo pipefail
until redis-cli -u "$BRIDGE_REDIS_URL" --raw GET "$PLAN_KEY" \
  | jq -e '.steps[] | select(.step_name == "deploy_os" and .status == "running")' >/dev/null
do
  sleep 2
done

redis-cli -u "$BRIDGE_REDIS_URL" --raw GET "$PLAN_KEY" \
  | jq . | tee /tmp/lock-loss-plan-before.json
BEFORE_ATTEMPT="$(jq -r '.steps[] | select(.step_name == "deploy_os") | .attempt' /tmp/lock-loss-plan-before.json)"
BEFORE_BULL_ATTEMPTS="$(redis-cli -u "$BRIDGE_REDIS_URL" --raw HGET "$BULL_JOB_KEY" atm)"
BEFORE_BULL_ATTEMPTS="${BEFORE_BULL_ATTEMPTS:-0}"
test "$(jq -r '.metadata.rewound // false' /tmp/lock-loss-plan-before.json)" = false

INJECTED_AT_MS="$(python -c 'import time; print(time.time_ns() // 1_000_000)')"
python -m local.lock_loss replace "$DEVICE_ID" \
  --zone-id "$ZONE_ID" \
  --ttl-seconds "$LOCK_TIMEOUT_SECONDS"
```

`replace` atomically swaps the held UUID token for a foreign token with a 60-second TTL. The owner therefore fails its next 20-second renewal, while the replacement prevents another worker from acquiring the device before the original lock timeout. `delete` is available for the immediate-expiry variant:

```bash
set -euo pipefail
python -m local.lock_loss delete "$DEVICE_ID" --zone-id "$ZONE_ID"
```

Both forms refuse to run unless `LOCAL_SIMULATION_ENABLED=true`, Redis resolves to loopback, and the exact namespaced lock currently exists.

### Assert delayed handoff without recovery

Wait for the active job to enter BullMQ's delayed set, save the evidence, and verify its due time is later than the injected lock timeout:

```bash
set -euo pipefail
while :; do
  DELAY_SCORE="$(redis-cli -u "$BRIDGE_REDIS_URL" --raw ZSCORE "$DELAYED_KEY" "$BULL_JOB_ID")"
  if test -n "$DELAY_SCORE"; then break; fi
  sleep 2
done

redis-cli -u "$BRIDGE_REDIS_URL" --raw ZRANGE "$DELAYED_KEY" 0 -1 WITHSCORES \
  | tee /tmp/lock-loss-bullmq-delayed.txt

python - "$DELAY_SCORE" "$INJECTED_AT_MS" "$LOCK_TIMEOUT_SECONDS" <<'PY'
import sys

due_ms = int(float(sys.argv[1])) // 4096
minimum_ms = int(sys.argv[2]) + int(sys.argv[3]) * 1000
print(f"delayed_due_ms={due_ms} minimum_ms={minimum_ms}")
if due_ms <= minimum_ms:
    raise SystemExit("delayed job is not due beyond the device-lock timeout")
PY

redis-cli -u "$BRIDGE_REDIS_URL" --raw GET "$PLAN_KEY" \
  | jq . | tee /tmp/lock-loss-plan-delayed.json
AFTER_ATTEMPT="$(jq -r '.steps[] | select(.step_name == "deploy_os") | .attempt' /tmp/lock-loss-plan-delayed.json)"
AFTER_BULL_ATTEMPTS="$(redis-cli -u "$BRIDGE_REDIS_URL" --raw HGET "$BULL_JOB_KEY" atm)"
AFTER_BULL_ATTEMPTS="${AFTER_BULL_ATTEMPTS:-0}"

test "$AFTER_ATTEMPT" = "$BEFORE_ATTEMPT"
test "$AFTER_BULL_ATTEMPTS" = "$BEFORE_BULL_ATTEMPTS"
test "$(jq -r '.metadata.rewound // false' /tmp/lock-loss-plan-delayed.json)" = false
```

The three assertions are the invariants: no saga attempt increment, no BullMQ attempt increment, and no recovery rewind.

### Force the second zone controller to claim and verify completion

BullMQ has no worker affinity, so stop the first zone controller only after the delayed-state assertions. This makes the second zone controller claim deterministic without changing the lock-loss path under test:

```bash
set -euo pipefail
SECOND_ZCTRL="$(test "$FIRST_ZCTRL" = spoke && printf spoke-1 || printf spoke)"
process-compose -U -u "$PC_SOCKET_PATH" process stop "$FIRST_ZCTRL"

SECOND_LOG="$LOG_DIR/$SECOND_ZCTRL.stdout.log"
until rg -q "Starting saga .*${PLAN_ID}" "$SECOND_LOG"; do sleep 2; done

until test "$(
  redis-cli -u "$BRIDGE_REDIS_URL" --raw GET "$PLAN_KEY" | jq -r '.status'
)" = complete
do
  sleep 5
done

redis-cli -u "$BRIDGE_REDIS_URL" --raw GET "$PLAN_KEY" \
  | jq . | tee /tmp/lock-loss-plan-final.json
until test "$(psql "$HUB_DATABASE_URL" -At -c \
  "SELECT \"lifecycleStatus\" FROM \"Server\" WHERE \"deviceId\" = '$DEVICE_ID'")" = PROVISIONED
do
  sleep 5
done

rg -e "$PLAN_ID" \
  -e 'Lock renewal failed' \
  -e 'lock lost' \
  -e 'rescheduled to delayed' \
  "$FIRST_LOG" "$SECOND_LOG" | tee /tmp/lock-loss-zctrl-handoff.log

process-compose -U -u "$PC_SOCKET_PATH" process start "$FIRST_ZCTRL"
```

The saved plan snapshots, delayed-set dump, and two zone controller log excerpt are the review artifacts. The final plan must be `complete`, the hub lifecycle must be `PROVISIONED`, and the second zone controller log must contain the resumed `Starting saga` line.

### Limitations

- The helper only mutates one exact device-lock key on loopback Redis; it is not wired into zone controller runtime code or production configuration.
- Lock loss is observed at the next renewal and enforced between saga steps. It cannot cancel an already-running SSH, BMC, or agent operation.
- Replacing the token is the deterministic timeout case. Deleting it permits immediate acquisition and is useful only when timeout gating is not under test.
- Stopping the first zone controller after the delayed transition controls which competing worker resumes; without that step either healthy zone controller in the zone may reclaim the job.
