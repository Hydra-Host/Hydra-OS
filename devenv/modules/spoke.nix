{
  pkgs,
  lib,
  config,
  inputs,
  ...
}:

# Spoke as a self-contained devenv unit: its init DAG task + the supervised processes. The
# spoke's runtime env is declarative Nix data attached via process-compose's per-process
# `environment` — it replicates what the bridge repo's `setup.sh dev` used to set (plus the
# brok-local sim values), so the spoke no longer sources setup.sh or the bridge repo's .env
# (the bridge app reads only the process env). The hub already works this way.
#
# MULTI-ZONE × MULTI-BRIDGE: one process PER (zone, bridge), not per zone-with-replicas. Each
# bridge's PORT/gRPC/hostname/zone are baked at eval time from modules/zones.nix (the Nix mirror
# of sim/scripts/local/zones.py) — so every process has a correct *static* readiness probe
# (process-compose can't template a probe port per replica, which is why we don't use replicas).
# Bridges in the same zone share BROKKR_ZONE_ID + REDIS_PREFIX → the same {zone}:lifecycle BullMQ
# queue → leader election + HA claim. A single default zone (sim-zone, index 0, 1 bridge) emits
# exactly one process named `spoke` on :8000/:9082 — byte-identical to the pre-zones setup.
let
  inherit ((import ./lib.nix)) cdRepo envKnobMeta;
  telegrafPkg = import ../pkgs/telegraf.nix { inherit pkgs inputs; };
  P = (import ./ports.nix).fromConfig config; # effective port/route map (overridable via config.ports)
  # the sim bridge and its telegraf-manager share this in place of the zone nomad variable
  simBridgeCredentialsToken = "sim-bridge-credentials";
  # Read at start, not baked at eval, so a network apply needs only a restart; a BMC outside
  # SIM_BMC_CIDR keeps https:443, and the gateway is the cidr's first host, as the iPXE embed derives it.
  readSimFleetNetwork = ''
    fleet_net=$(python -c '
    import ipaddress, sys, yaml
    net = yaml.safe_load(open(sys.argv[1]))["network"]
    print(ipaddress.ip_network(net["bmc_cidr"], strict=False), ipaddress.ip_network(net["cidr"], strict=False).network_address + 1)
    ' "$LOCAL_FLEET_PATH" 2>/dev/null) || fleet_net=
    [ -n "$fleet_net" ] || echo "WARN: no fleet network readable at $LOCAL_FLEET_PATH — starting on the eval-time BMC cidr and gateway" >&2
    read -r fleet_bmc_cidr fleet_gateway <<<"$fleet_net"
    export SIM_BMC_CIDR="''${fleet_bmc_cidr:-${config.fleet.network.bmc_cidr}}"
  '';
  Z = (import ./zones.nix) {
    inherit lib;
  }; # zoneUuid + port-block ordinal (mirrors zones.py)

  # SSH key the bridge bakes into discovery initrds (root SSH into Hydra OS Live VMs). devenv
  # evaluates impurely (as for HUB_REPO_PATH), so $HOME resolves at eval; override via a spoke
  # knob if your key name differs.
  sshKey = "${builtins.getEnv "HOME"}/.ssh/id_ed25519";

  bm = pkgs.stdenv.isLinux && config.fleet.planes.baremetal;
  inherit (config.fleet.baremetal) ifaceIp;
  hostArch = if pkgs.stdenv.isAarch64 then "arm64" else "amd64";
  bmArches = lib.sort (a: b: a < b) (
    lib.unique (
      map (n: if n.arch != null then n.arch else config.fleet.baremetal.arch) (
        lib.attrValues config.fleet.baremetal.nodes
      )
      ++ lib.optional config.fleet.planes.vm hostArch
    )
  );
  bmDiscoveryArchitectures =
    if bmArches == [ ] then config.fleet.baremetal.arch else lib.concatStringsSep "," bmArches;

  # Zone-agnostic spoke env — everything that's identical across every bridge in every zone.
  # Per-bridge identity (PORT/gRPC/hostname/url + BROKKR_ZONE_ID/REDIS_PREFIX) is layered on in
  # mkBridge below; it is intentionally NOT here.
  paths = (import ./spoke-paths.nix).forSlot config.stack.slot;
  baseSpokeEnv = {
    # --- setup.sh dev defaults, now declarative ---
    # the bridge keys every sim behavior (phone-home endpoint, sushy Redfish
    # http+port, agent.yaml grpc_address override, localenv banner) off BROKKR_ENV=local;
    # HH_ENV/ENVIRONMENT stay for older checkouts (BROKKR_ENV wins the resolution chain).
    BROKKR_ENV = "local";
    HH_ENV = "dev";
    ENVIRONMENT = "dev";
    ANALYTICS_ENABLED = "false";
    TFTP_ENABLED = "false";
    # /tmp is fine for the sim (wiped on macOS reboot); spoke:init mkdir -p's it.
    PERSISTENT_STORAGE_PATH = paths.storage;
    # per-slot agent staging dir (spoke:init symlinks the bundle here); the bridge's
    # agent-unit render reads these with /opt/brokkr/agent defaults (buildAgentBundleConfig).
    AGENT_BUNDLE_PATH = "${paths.agent}/main.js";
    AGENT_UNIT_PATH = "${paths.agent}/brokkr-bridge-agent.service";
    SSH_KEY_PATH = sshKey;
    BRIDGE_SSH_PRIVKEY_PATH = sshKey;

    # --- datastores (local, native). Previously forced in the exec after setup.sh; now plain env. ---
    REDIS_URL = P.urls.redis;
    # Redis at-rest encryption key — the bridge fails closed without it in every env. Committed
    # NON-SECRET local-dev default; MUST stay stable across restarts (a changing key orphans every
    # seeded DeviceSecret). See modules/zone-crypto.nix bridgeAtRestKey for the full rationale.
    BRIDGE_AT_REST_KEY = config.zoneCrypto.bridgeAtRestKey;

    # --- sim behavior ---
    LOCAL_SIMULATION_ENABLED = "true";
    BRIDGE_DEVICE_BINDING_MODE = "observe";
    # fleet:init warms the discovery images and the VMs power on before any hub job opens a boot intent
    HYDRAOS_BOOT_INTENT_MODE = "observe";
    # Local dev runs no nginx TLS terminator, so agents dial plaintext gRPC. This is the dedicated
    # knob for that (independent of LOCAL_SIMULATION_ENABLED, which also flips auth-bypass/seeding).
    GRPC_INSECURE = "true";
    BRIDGE_ORCHESTRATOR_ENABLED = "true";
    BRIDGE_API_VERSION = "0.0.0-dev";
    # flavor-less: every synced flavor shares this one value and the bridge appends its own suffix,
    # so a `-light` alias here would send the full tree to the light one.
    BROKKR_LIVE_VERSION = "latest-prod";
    # derived from the single asset-origin knob (config.osLayerCache.originHost); no parallel literal.
    # flavor-less root: the bridge appends -light to the version segment and syncs one tree per flavor.
    DISCOVERY_BASE_URL = "https://${config.osLayerCache.originHost}/brokkr-live";
    # the light image only fits the simulated VMs; the bm overlay below adds full for real machines.
    DISCOVERY_FLAVORS = "light";
    # device fetches OS-layer blobs from {OS_LAYER_URL}/sha256:<hash>; point at the local
    # nginx cache (:8888) so repeat provisions skip the CDN re-pull.
    OS_LAYER_URL = P.urls.osLayer;
    # sim VM arch always equals the host arch, so sync/serve only this host's images.
    DISCOVERY_ARCHITECTURES = hostArch;
    # always all-interfaces, independent of the LAN toggle: the simulated VMs + the device agents
    # reach the bridge (iPXE/TFTP/HTTP, gRPC) at the data-plane gateway IP, so it must bind it.
    GRPC_INTERNAL_HOST = "0.0.0.0";
    HOST = "0.0.0.0";
    HTTPS_DOWNLOAD_TIMEOUT = "3600";
    HTTPS_RETRY_ATTEMPTS = "3";
    HTTPS_RETRY_DELAY = "5";
    HTTPS_VERIFY_SSL = "true";
    AGENT_SSH_FORCE_REDEPLOY = "true";
    LOG_LEVEL = "debug";
    # human-readable console in the sim (prod uses json for the journald/Gravwell pipeline).
    LOG_FORMAT = "console";
    BRIDGE_SYNC_ENABLED = "true";

    # Mirrors of the bridge app's own defaults (monitoring.config.ts, bullmq.config.ts), pinned so
    # Nix declares every spoke knob the control center can override instead of leaving three unset
    # — a knob with no Nix-side value has no default the UI can read back or revert to.
    MONITORING_LOGS_ENABLED = "false";
    LIFECYCLE_WORKER_CONCURRENCY = "10";
    COLLECTION_WORKER_CONCURRENCY = "1";

    # Telegraf telemetry (TS port of the prod nomad telegraf task). Each bridge's co-located
    # telegraf-manager renders per-device inputs to its owned.conf; the sibling `<bridge>-telegraf`
    # process (mkTelegraf below) watches that dir via --watch-config and remote_writes to the sim's
    # Thanos receive (devenv.nix processes.thanos). Flip TELEGRAF_ENABLED=false (here or via a stack
    # override) to drop the telegraf and telegraf-manager processes.
    TELEGRAF_ENABLED = "true";
    # Per-tier scrape cadence (integer seconds). Liveness fast, Redfish telemetry mid,
    # drive/NIC health slow, near-static identity hourly.
    TELEGRAF_INTERVAL_ICMP = "60";
    TELEGRAF_INTERVAL_CHASSIS_STATUS = "120";
    TELEGRAF_INTERVAL_SENSORS = "300";
    TELEGRAF_INTERVAL_HEALTH = "600";
    TELEGRAF_INTERVAL_INVENTORY = "3600";
    TELEGRAF_INTERVAL_PDU_SNMP = "300";
  }
  // lib.optionalAttrs config.fleet.planes.vm {
    SIM_REDFISH_PORT = toString P.ports.redfish;
  }
  // lib.optionalAttrs pkgs.stdenv.isLinux {
    BRIDGE_NODE_BIN = "${config.env.DEVENV_STATE}/baremetal/node";
  }
  // lib.optionalAttrs bm {
    DHCP_PROXY_PEER_AUTHORITATIVE = "true";
    TFTP_ENABLED = "true";
    BRIDGE_IPXE_BUILDS_STRICT = "true";
    OS_LAYER_URL = "http://${ifaceIp}:${toString P.ports.nginx}/assets";
    DISCOVERY_ARCHITECTURES = bmDiscoveryArchitectures;
    # light first so the VMs keep booting while the multi-GB full tree downloads.
    DISCOVERY_FLAVORS = if config.fleet.planes.vm then "light,full" else "full";
    BRIDGE_GRPC_DIALBACK_HOST = ifaceIp;
    # Read by the spoke exec, not baked into it: the exec lands in the tasks.json every process
    # command names, so a plane-dependent exec would make a plane flip recreate every process.
    BRIDGE_NODE_BIN_REQUIRED = "true";
  };

  # Control-center knobs, described from the code that consumes each one. No default is restated:
  # modules/overrides.nix reads every one back out of stackDefaults.spoke below. The spoke has no
  # knob-name -> env-key remap, so no knob here carries an alias.
  spokeKnobs = {
    LOG_LEVEL = {
      label = "Log level";
      group = "Logging";
      kind = "select";
      # `warning`, not `warn`: core/logging/zctrl-logger.ts honours only debug/warning/error and
      # silently reads everything else as info, so offering `warn` would hand back info-level logs.
      choices = [
        "debug"
        "info"
        "warning"
        "error"
      ];
      description = "Bridge minimum log level and the `debug` flag on its ApplicationConfig; only debug/warning/error are recognised, anything else reads as info. Also stamped into the rendered agent.yaml and the discovery initrd, so it sets the device agent's verbosity too.";
    };
    LOG_FORMAT = {
      label = "Log format";
      group = "Logging";
      kind = "select";
      choices = [
        "console"
        "json"
      ];
      description = "Picks the stdout formatter: `console` gives the colourised human line, anything else emits one-line JSON records carrying app_name/job_id/log_level for the journald pipeline. Console in the sim, json in prod.";
    };
    MONITORING_LOGS_ENABLED = {
      label = "Monitoring logs";
      group = "Logging";
      kind = "bool";
      description = "Keeps HTTP access-log lines for /api/monitoring/ requests instead of dropping them. OFF silences that whole prefix; ON is for debugging the monitoring and metrics endpoints. Successful 200s are filtered out either way.";
    };
    TELEGRAF_ENABLED = {
      label = "Telegraf telemetry";
      group = "Monitoring";
      kind = "bool";
      description = "Per-bridge telegraf agent: scrapes device metrics (ICMP/IPMI/Redfish + PDU SNMP) via the bridge and remote_writes to the local Thanos. OFF removes the telegraf process and leaves the bridge config-writer inert.";
    };
    LIFECYCLE_WORKER_CONCURRENCY = {
      label = "Lifecycle concurrency";
      group = "Workers";
      kind = "number";
      description = "BullMQ concurrency of the lifecycle worker that runs saga.run / diagnostics.run / testing.run. Raising it lets one bridge drive more device sagas at once (more concurrent provisions, more Redis and BMC load); 1 serialises them.";
    };
    COLLECTION_WORKER_CONCURRENCY = {
      label = "Collection concurrency";
      group = "Workers";
      kind = "number";
      description = "BullMQ concurrency of the collection worker that runs the inventory collections auto-enqueued when an agent registers. 1 inventories one device at a time; raise it to collect several devices concurrently.";
    };
    OS_LAYER_URL = {
      label = "OS layer URL";
      group = "Boot/cache";
      kind = "text";
      description = "Base URL of the OS-layer blob store the bridge hands to the device agent: every deploy layer resolves as {OS_LAYER_URL}/sha256:<hash>. Pointing it at the local nginx cache is what lets repeat provisions skip the CDN re-pull.";
    };
    DISCOVERY_BASE_URL = {
      label = "Discovery/ISO base URL";
      group = "Boot/cache";
      kind = "text";
      description = "Flavor-less root of the Hydra OS Live artifact tree the bridge syncs from. The full image a real machine boots lives at {base}/{version}/{arch}/ and the light image the simulated VMs boot at {base}/{version}-light/{arch}/; the bridge fetches each manifest.json and every file it lists (vmlinuz, initrd.img, the discovery ISO) into the dir the iPXE chain serves. Which flavors sync follows the planes (DISCOVERY_FLAVORS): light alone for the VM plane, light and full once the bare-metal plane is on.";
    };
    BROKKR_LIVE_VERSION = {
      label = "Hydra OS Live (ISO) version";
      group = "Boot/cache";
      kind = "text";
      description = "Selects which Hydra OS Live discovery build the bridge syncs, interpolated into the manifest URL and reported to the hub in the leader-election entry. A `latest-*` alias resolves through the manifest's own version pointer and re-checks every boot.";
    };
    BRIDGE_SYNC_ENABLED = {
      label = "Sync/update ISO on boot";
      group = "ISO download";
      kind = "bool";
      description = "Gates the bridge_sync startup task, which downloads or refreshes the discovery images (kernel, initrd, ISO) for every arch at boot. OFF only asserts the images already on disk — a faster boot that serves whatever is there.";
    };
    HTTPS_DOWNLOAD_TIMEOUT = {
      label = "Download timeout (s)";
      group = "ISO download";
      kind = "number";
      description = "Whole-transfer deadline in seconds for each discovery image the sync client downloads; exceeding it aborts that file and burns a retry attempt. Lower it to fail fast on a stalled mirror — values under 30s are rejected as too low for multi-GB ISOs.";
    };
    HTTPS_RETRY_ATTEMPTS = {
      label = "Retry attempts";
      group = "ISO download";
      kind = "number";
      description = "Tries the sync client makes per manifest fetch and per file download (1-10). A retry resumes from the partial .tmp via a Range request, so raising it mostly buys tolerance of a flaky asset host at the cost of a longer failure path.";
    };
    HTTPS_RETRY_DELAY = {
      label = "Retry delay (s)";
      group = "ISO download";
      kind = "number";
      description = "Fixed sleep in seconds between discovery-sync retry attempts, with no backoff. 0 retries immediately; raise it to back off a rate-limiting or recovering asset host.";
    };
    HTTPS_VERIFY_SSL = {
      label = "Verify SSL";
      group = "ISO download";
      kind = "bool";
      danger = true;
      description = "TLS verification for the discovery-sync HTTP client. OFF accepts a self-signed asset host but makes the manifest's own sha256sums attacker-controlled, and startup refuses it outside a simulated or local/dev environment. It does not affect Redfish/BMC TLS.";
    };
    # read-only until a reader exists: presenting an inert knob as editable is what made a save
    # answer ok and change nothing.
    AGENT_SSH_FORCE_REDEPLOY = {
      label = "Force agent redeploy";
      group = "Behavior";
      kind = "bool";
      editable = false;
      description = "Declared for the bridge but read nowhere in apps/zctrl or apps/live-agent, so flipping it has no runtime effect today.";
    };
    ANALYTICS_ENABLED = {
      label = "Analytics";
      group = "Behavior";
      kind = "bool";
      editable = false;
      description = "Parsed into the bridge's ApplicationConfig, but nothing downstream reads that field — no analytics client is gated on it today, so flipping it changes only the config value.";
    };
  };

  # hub repo-path override flows to spoke too (monorepo: hub + bridge share the same checkout).
  hubRepoPath = lib.optionalAttrs (config.stackOverrides.hub ? HUB_REPO_PATH) {
    inherit (config.stackOverrides.hub) HUB_REPO_PATH;
  };

  # control-center stack-settings overrides win over the static spoke defaults (but NOT over the
  # per-bridge identity, which mkBridge layers last). Used as the base for every bridge + by spoke:init.
  spokeEnv = baseSpokeEnv // hubRepoPath // config.stackOverrides.spoke;

  # zone-crypto (S1) master switch: only wire the bridge enrollment env when the hub is keyed
  # (zoneCrypto.hubPrivateKey set). Unkeyed → no BROKKR_HUB_URL → bridges stay fully dormant
  # (pre-S1 plaintext), byte-identical to before this knob existed. See modules/zone-crypto.nix.
  hubKeyed = config.zoneCrypto.hubPrivateKey != "";

  # Per-zone Redis ACL (modules/redis-acl.nix): when enabled, each spoke connects as its zone's
  # `brokkr-spoke-<zoneId>` ACL user instead of the open default user, exercising the exact rule
  # self-hosters get. The password is a committed NON-SECRET deterministic constant (URL-safe
  # charset — no percent-encoding needed in REDIS_URL) that the redis-acl:seed task below applies
  # to Redis + the hub DB; it protects nothing (throwaway local sim data on loopback).
  aclEnabled = config.redisAcl.enable;
  simAclPasswordFor = zoneName: "sim-acl-${zoneName}-nonsecret";
  scopedRedisUrlFor =
    zoneId: zoneName:
    "redis://brokkr-spoke-${zoneId}:${simAclPasswordFor zoneName}@${P.hosts.loopback}:${toString P.ports.redis}";

  # Postgres URL for the sim init tasks (mint/seed). Composed from the same port map + identity the
  # hub uses, so the scripts hit the same local DB the hub seeds. Runtime-relative DEVENV_STATE.
  pgUrl = P.mkPgUrl { inherit (config.identity.pg) user password db; };

  # Per-zone runtime registration-token drop dir. The keyed-only mint task writes each zone's
  # freshly minted token to <tokenDir>/<zoneName>.token between hub-healthy and spoke-start; a
  # bridge whose Nix-knob token (zoneCrypto.tokens.<zone>) is empty reads it from there at launch.
  tokenDir = "${config.env.DEVENV_STATE}/zone-crypto/tokens";
  tokenFileFor = zoneName: "${tokenDir}/${zoneName}.token";

  # Env the sim-only init tasks (mint/seed-bmc) need so the sim-gated service paths unlock and the
  # scripts find the local DB + rendered fleet. NODE_ENV stays unset (the sim gate refuses
  # production); HH_ENV=dev is in the default AUTH_BYPASS_ALLOWED_ENVS, so isLocalSimulationEnabled
  # passes. Rendered once, exported in each task's exec.
  simTaskEnv = {
    DATABASE_URL = pgUrl;
    REDIS_URL = P.urls.redis; # seed:sim-bmc pins the zone controllers' BMC cipher cache
    LOCAL_SIMULATION_ENABLED = "true";
    HH_ENV = "dev";
    inherit (config.env) LOCAL_FLEET_PATH DEVENV_STATE; # DEVENV_STATE: BM seal locates baremetal/bmc-creds.json
  };
  exportSimTaskEnv = lib.concatStringsSep "\n" (
    lib.mapAttrsToList (n: v: "export ${n}=${lib.escapeShellArg v}") simTaskEnv
  );

  # zones from the fleet topology, annotated with each zone's contiguous spoke-port base ordinal.
  # A disabled zone starts no bridge, provisions no ACL user and mints no token — everything
  # downstream of this list inherits the filter.
  annotatedZones = Z.withPortBlocks (
    lib.mapAttrsToList (name: z: {
      inherit name;
      inherit (z) index bridges;
    }) (lib.filterAttrs (_: z: z.enable) config.fleet.zones)
  );

  # The process name for bridge `b` of zone `z`. The primary (zone 0, bridge 0) keeps the bare name
  # `spoke` for back-compat; everything else is suffixed and stays globally unique.
  procNameOf =
    z: b:
    if z.index == 0 then
      (if b == 0 then "spoke" else "spoke-${toString b}")
    else
      "spoke-${z.name}${lib.optionalString (b > 0) "-${toString b}"}";

  # One tuple per (zone, HA bridge) — the single source for a bridge's process name, ports and zone
  # UUID. ordinal = zone's base + bridge index → a unique port across the whole fleet (mirrors
  # zones.py:spoke_port_blocks). mkBridge, mkTelegraf, allSpokeNames and the published labBridges
  # roster all consume this list, so the derivation exists exactly once.
  bridgeRoster = lib.concatMap (
    z:
    map (
      b:
      let
        ordinal = z.baseOrdinal + b;
      in
      {
        proc = procNameOf z b;
        zone = z.name;
        replica = b;
        port = P.ports.spoke.base + P.ports.spoke.step * ordinal;
        grpc = P.ports.spokeGrpc.base + P.ports.spokeGrpc.step * ordinal;
        telegrafManagerPort = P.ports.telegrafManager.base + P.ports.telegrafManager.step * ordinal;
        # zone 0 honors the BRIDGE_ZONE_ID override knob (single-zone back-compat); other zones
        # derive their UUID from the index. This is the Redis prefix + Hub Zone UUID for the bridge.
        zoneId = if z.index == 0 then config.env.BRIDGE_ZONE_ID else Z.zoneUuid z.index;
      }
    ) (lib.range 0 (z.bridges - 1))
  ) annotatedZones;

  # Every spoke process name across the fleet (zones × their HA bridges).
  allSpokeNames = map (r: r.proc) bridgeRoster;

  # --- Telegraf (sim port of the prod nomad telegraf task) --------------------------------------
  # Effective toggle: baseSpokeEnv sets it true; a stack override can flip it. Gates BOTH the
  # bridge's writer (via the env above) and the telegraf process set below, so they never drift.
  telegrafEnabled = (spokeEnv.TELEGRAF_ENABLED or "true") == "true";

  # Each bridge's co-located telegraf-manager renders its owned.conf into
  # <stateDir>/telegraf-manager/<bridgeProc>/telegraf.d/; the sibling telegraf process watches that
  # dir. State lives under DEVENV_STATE (writable; wiped by local:reset) — the prod
  # /opt/brokkr/telegraf-conf host bind has no sim analogue.
  telegrafManagerConfDirFor =
    bridgeProc: "${config.env.DEVENV_STATE}/telegraf-manager/${bridgeProc}/telegraf.d";
  # No auth/TLS: the sim's Thanos receive is a loopback-only single-node receiver (devenv.nix).
  thanosRemoteWriteUrl = "http://${P.hosts.loopback}:${toString P.ports.thanosRemoteWrite}/api/v1/receive";
  # Shared SNMPv2c community the rendered owned.conf references as ${PDU_SNMP_COMMUNITY} for PDU
  # polling (matches the prod pdu-bootstrap default); unused when the sim fleet has no PDUs.
  pduSnmpCommunity = "hailhydra123";

  # Per-bridge telegraf base config: [[inputs.internal]] keeps telegraf up before any owned.conf
  # exists; outputs.http remote_writes everything to the sim's Thanos receive. No global_tags: series
  # are keyed by hostname alone, as in the prod task.
  mkTelegrafConf =
    bridgeProc:
    pkgs.writeText "telegraf-${bridgeProc}.conf" ''
      [agent]
        interval = "30s"
        round_interval = true
        metric_batch_size = 5000
        # Bumped from 10k: a real BMC's sensors tier plus a startup/reload flush overran the buffer
        # (100k+ metrics dropped), so nothing reached Thanos. 100k gives headroom for those bursts.
        metric_buffer_limit = 100000
        collection_jitter = "5s"
        flush_interval = "30s"
        flush_jitter = "5s"
        omit_hostname = false

      [[inputs.internal]]

      [[outputs.http]]
        url = "${thanosRemoteWriteUrl}"
        method = "POST"
        data_format = "prometheusremotewrite"
        timeout = "15s"
        [outputs.http.headers]
          Content-Type = "application/x-protobuf"
          Content-Encoding = "snappy"
          X-Prometheus-Remote-Write-Version = "0.1.0"
    '';

  mkBridge =
    r:
    let
      inherit (r)
        proc
        zone
        port
        grpc
        zoneId
        ;
      bridgeStorage = "${spokeEnv.PERSISTENT_STORAGE_PATH}/${proc}";
      env =
        spokeEnv
        // {
          PORT = toString port;
          GRPC_INTERNAL_PORT = toString grpc;
          GRPC_EXTERNAL_PORT = toString grpc;
          BRIDGE_HOSTNAME = proc; # leader-election identity + the host agents dial back; globally unique
          # the exec below derives SIM_BMC_CIDR, and BRIDGE_URL unless the bm env sets it, from this file at each start
          inherit (config.env) LOCAL_FLEET_PATH;
          BROKKR_ZONE_ID = zoneId;
          REDIS_PREFIX = zoneId;
          PERSISTENT_STORAGE_PATH = bridgeStorage;
          # BRIDGE_API_URL is the loopback base the rendered inputs scrape (/api/monitoring/ping +
          # /device/sensors). TELEGRAF_MANAGER_URL is where the bridge pushes its owned-device set so
          # the co-located telegraf-manager can render the conf.
          BRIDGE_API_URL = "http://${P.hosts.loopback}:${toString port}";
          TELEGRAF_MANAGER_URL = "http://${P.hosts.loopback}:${toString r.telegrafManagerPort}";
          # shared with the co-located telegraf-manager; the bridge refuses its credential routes without it
          BRIDGE_CREDENTIALS_TOKEN = simBridgeCredentialsToken;
          # the bridge's PDU probe checks v2c reachability with the same community telegraf polls with
          PDU_SNMP_COMMUNITY = pduSnmpCommunity;
        }
        // lib.optionalAttrs aclEnabled {
          # Zone-scoped Redis credential (see redis-acl.nix). The redis-acl:seed task provisions
          # the ACL user before spoke start; ioredis retries cover any startup race.
          REDIS_URL = scopedRedisUrlFor zoneId zone;
        }
        // lib.optionalAttrs config.telemetry.enable {
          # Local observability sink (modules/telemetry.nix): the spoke consumes no
          # secretspec, so the OTLP endpoint is hand-wired here. Resource attrs
          # (bridge_id, zone) derive in-code from BRIDGE_HOSTNAME/BROKKR_ZONE_ID.
          OTEL_EXPORTER_OTLP_ENDPOINT = "http://${P.hosts.loopback}:${toString P.ports.otlpHttp}";
          # Match the sink's 15s cadence — see the hub's OTEL_METRIC_EXPORT_INTERVAL note.
          OTEL_METRIC_EXPORT_INTERVAL = "15000";
        }
        // lib.optionalAttrs config.ufmSim.enable {
          # Simulated UFM (modules/ufm-sim.nix). The certificate is the CA, so UFM_TLS_VERIFY stays on.
          BRIDGE_PLUGIN_UFM_ENABLED = "true";
          UFM_URLS = config.ufmSim.url;
          UFM_USERNAME = config.ufmSim.username;
          UFM_PASSWORD = config.ufmSim.password;
          UFM_CA_FILE = config.ufmSim.caFile;
        }
        // lib.optionalAttrs hubKeyed {
          # zone-crypto (S1) enrollment, wired only when the hub is keyed (else absent → dormant).
          # BROKKR_HUB_URL is the bridge's master switch + the base for the hub /enroll call (public
          # API). The registration token is PER ZONE (Hub Zone.name): an explicit zoneCrypto.tokens.<z>
          # knob wins; otherwise the sim mint task drops it at tokenFileFor the zone and the exec
          # below exports it at launch (only the leader consults the token; followers load
          # zone_crypto from this zone's Redis). The marker defaults to /var/lib/... (unwritable on
          # macOS), so pin a per-bridge path under the sim's persistent-storage dir.
          # A dial-out from this box (the bridge POSTs /enroll), so it stays on loopback rather than
          # following the browser-facing public origin.
          BROKKR_HUB_URL = P.urls.dial.hubApi;
          BROKKR_REGISTRATION_TOKEN = config.zoneCrypto.tokens.${zone} or "";
          BRIDGE_REGISTRATION_TOKEN_FILE = tokenFileFor zone;
          BRIDGE_ZONE_CRYPTO_MARKER_PATH = "${bridgeStorage}/zone-crypto.lock";
        }
        # in the env beside BRIDGE_GRPC_DIALBACK_HOST, so a planes flip's project update moves both together
        // lib.optionalAttrs bm {
          BRIDGE_URL = "http://${ifaceIp}:${toString port}";
        };
    in
    {
      name = proc;
      value = {
        # When keyed, a bridge can't enroll without a token, so gate it on the mint task (which runs
        # after hub-api healthy). Unkeyed: no mint task, no dependency — byte-identical to before.
        after = [
          "spoke:init"
          "devenv:processes:redis"
        ]
        # The bring-up DAG's seed→spoke edge, stated directly. Without it the edge rides on
        # zone-crypto:mint-tokens / redis-acl:seed and disappears when either knob is turned off.
        ++ lib.optionals (!config.remoteInfra.enable) [ "sim:seed" ]
        ++ lib.optionals pkgs.stdenv.isLinux [
          "data-bridge:up"
          "spoke:cap"
        ]
        ++ lib.optionals hubKeyed [ "zone-crypto:mint-tokens" ]
        # the bridge reads UFM_CA_FILE once, when the ufm plugin boots
        ++ lib.optionals config.ufmSim.enable [ "ufm-sim:cert" ]
        # The spoke's REDIS_URL carries the zone-scoped ACL credential, so the user must exist
        # before the bridge's first Redis command (or it would sit in auth-retry until seeded).
        ++ lib.optionals (aclEnabled && !config.remoteInfra.enable) [ "redis-acl:seed" ];
        process-compose = {
          environment = lib.mapAttrsToList (n: v: "${n}=${v}") env;
          namespace = "spoke";
          description = "Bridge";
        };
        # Token resolution: the Nix-knob token (already in BROKKR_REGISTRATION_TOKEN) wins; else, if
        # the mint task dropped a non-empty token file, export it. A bridge that already cached its
        # zone_crypto in Redis ignores the token entirely (cache-first bootstrap), so a stale file is
        # harmless.
        exec = ''
          ${cdRepo "HUB_REPO_PATH"}
          export ASSETS_DIR="$PWD/apps/zctrl/assets"
          if [ -z "''${BROKKR_REGISTRATION_TOKEN:-}" ] && [ -s "''${BRIDGE_REGISTRATION_TOKEN_FILE:-}" ]; then
            export BROKKR_REGISTRATION_TOKEN="$(cat "$BRIDGE_REGISTRATION_TOKEN_FILE")"
          fi
          ${readSimFleetNetwork}
          export BRIDGE_URL="''${BRIDGE_URL:-http://''${fleet_gateway:-${P.hosts.dataPlaneGateway}}:${toString port}}"
          # VRRP sim e2e (modules/vrrp-sim.nix, opt-in): put the fake `ip`/`arping` first on PATH
          # so the reconciler binds VIPs against a state file, not a real interface. No-op when unset.
          if [ -n "''${VRRP_SIM_SHIM_DIR:-}" ]; then
            export PATH="$VRRP_SIM_SHIM_DIR:$PATH"
          fi
          BRIDGE_NODE_BIN="''${BRIDGE_NODE_BIN:-node}"
          if [ "$BRIDGE_NODE_BIN" != node ] && [ ! -x "$BRIDGE_NODE_BIN" ]; then
            if [ "''${BRIDGE_NODE_BIN_REQUIRED:-}" = true ]; then
              echo "capped node binary missing at $BRIDGE_NODE_BIN — run the fleet planes Apply from the control center (provisions the ambient-cap wrapper)" >&2
              exit 1
            fi
            echo "WARN: capped node binary missing at $BRIDGE_NODE_BIN (see the spoke:cap task log) — DHCP cannot bind :67; starting plain node" >&2
            BRIDGE_NODE_BIN=node
          fi
          # an orphaned bridge on these ports would answer the health probe while this start died
          export REAP_LSOF=${pkgs.lsof}/bin/lsof
          . "${config.devenv.root}/devenv/lib/spoke-guard.sh"
          spoke_port_guard "$PWD" "$PORT" "$GRPC_INTERNAL_PORT" || exit 1
          # --watch: restart when spoke-watch rewrites dist. Caps survive reloads — the bm
          # BRIDGE_NODE_BIN is the ambient-cap wrapper, and the bridge node --watch spawns inherits them.
          spoke_supervise "$BRIDGE_NODE_BIN" ${lib.optionalString config.spoke.watch "--watch --watch-preserve-output "}apps/zctrl/dist/main.js
        '';
        ready = {
          http.get = {
            host = P.hosts.loopback;
            inherit port;
            path = "/api/health";
          };
          initial_delay = 3;
          period = 2;
          probe_timeout = 5;
          failure_threshold = 60;
        };
        # pc tracks devenv-tasks, so parent_only = false reaches that group only; spoke_supervise hands the stop to node.
        # 10s then SIGKILL: a restart that cannot end the old bridge fails fast instead of waiting out the 45s budget.
        process-compose = {
          shutdown = {
            signal = 15;
            timeout_seconds = 10;
            parent_only = false;
          };
        };
        restart.on = "on_failure";
      };
    };

  # one telegraf process per bridge. prod runs one telegraf per host; the sim co-locates every
  # bridge on one host, so each gets its own watched conf dir + scrape target (BRIDGE_API_URL). The
  # base config keeps it healthy with zero devices, so it can start as soon as its bridge does and
  # buffer/retry remote_writes until thanos is up — no hard cross-module ordering on thanos.
  mkTelegraf =
    r:
    let
      bridgeProc = r.proc;
      confDir = telegrafManagerConfDirFor bridgeProc;
      baseConf = mkTelegrafConf bridgeProc;
    in
    {
      name = "${bridgeProc}-telegraf";
      value = {
        after = [ "devenv:processes:${bridgeProc}" ];
        process-compose = {
          # PDU_SNMP_COMMUNITY backs the ${...} ref the rendered owned.conf emits for PDU SNMP, and
          # BRIDGE_CREDENTIALS_TOKEN the one its secret store sends to telegraf-manager's secrets route.
          environment = [
            "PDU_SNMP_COMMUNITY=${pduSnmpCommunity}"
            "BRIDGE_CREDENTIALS_TOKEN=${simBridgeCredentialsToken}"
          ];
          namespace = "spoke";
          description = "Telegraf";
        };
        # poll (re-stat every 250ms), NOT notify: poll is the only reload trigger that survives
        # prod's container split, where bridge-api and telegraf are separate Docker containers
        # sharing a bind-mounted dir — fsnotify/inotify across that boundary is unreliable (and
        # nonexistent on Docker Desktop). The sim matches prod's trigger for fidelity even though
        # here confDir is a plain shared dir (native co-located processes, no mount): both just
        # reference the same path (TELEGRAF_OWNED_CONF_PATH lives directly under it). The writer's
        # atomic rename means poll only ever sees a complete owned.conf, never a partial write.
        # --watch-interval 30s: the default poll is 250ms, far more often than needed — the writer
        # debounces 30s and only rewrites when the owned-device set changes, so 30s tracks it 1:1.
        exec = ''
          mkdir -p ${lib.escapeShellArg confDir}
          exec ${telegrafPkg}/bin/telegraf \
            --config ${baseConf} \
            --config-directory ${lib.escapeShellArg confDir} \
            --watch-config poll \
            --watch-interval 30s
        '';
        restart.on = "on_failure";
      };
    };

  # One telegraf-manager per bridge; its sibling telegraf watches the manager's owned.conf.
  mkTelegrafManager =
    r:
    let
      inherit (r) proc port telegrafManagerPort;
      confDir = telegrafManagerConfDirFor proc;
      # inherit the per-tier interval knobs; sensor scrapes use the manager's own 90s scrape timeout.
      telegrafRenderEnv = lib.filterAttrs (n: _: lib.hasPrefix "TELEGRAF_INTERVAL_" n) spokeEnv;
      env =
        telegrafRenderEnv
        // {
          HOST = P.hosts.loopback;
          PORT = toString telegrafManagerPort;
          BRIDGE_API_URL = "http://${P.hosts.loopback}:${toString port}";
          TELEGRAF_OWNED_CONF_PATH = "${confDir}/owned.conf";
          TELEGRAF_MANAGER_VERSION = spokeEnv.BRIDGE_API_VERSION or "sim";
          BRIDGE_CREDENTIALS_TOKEN = simBridgeCredentialsToken;
        }
        // lib.optionalAttrs config.fleet.planes.vm {
          inherit (config.env) LOCAL_FLEET_PATH;
          inherit (spokeEnv) LOCAL_SIMULATION_ENABLED SIM_REDFISH_PORT;
        };
    in
    {
      name = "${proc}-telegraf-manager";
      value = {
        process-compose = {
          environment = lib.mapAttrsToList (n: v: "${n}=${v}") env;
          # Gate on the bridge being HEALTHY, not just started: the manager reads BMC credentials from the
          # bridge, which only answers once Fastify is listening. Plain start-order (`after`) let the manager
          # tick ahead of a still-booting bridge and log a spurious "fetch failed" WARN before self-healing
          # on the next tick.
          depends_on."${proc}".condition = "process_healthy";
          namespace = "spoke";
          description = "Telegraf manager";
        };
        exec = ''
          ${cdRepo "HUB_REPO_PATH"}
          ${lib.optionalString config.fleet.planes.vm readSimFleetNetwork}
          export TELEGRAF_MANAGER_ASSETS_DIR="$PWD/apps/telegraf-manager/assets"
          pnpm exec turbo run build --filter=telegraf-manager
          exec node apps/telegraf-manager/dist/main.js
        '';
        ready = {
          http.get = {
            host = P.hosts.loopback;
            port = telegrafManagerPort;
            path = "/api/health";
          };
          initial_delay = 3;
          period = 2;
          probe_timeout = 5;
          failure_threshold = 60;
        };
        restart.on = "on_failure";
      };
    };
in
{
  # Pre-override spoke env published for the control center (modules/overrides.nix). baseSpokeEnv,
  # NOT spokeEnv: the point is the value a knob reverts TO, so neither the stack overrides nor the
  # hub's HUB_REPO_PATH passthrough may be folded in.
  stackDefaults.spoke = baseSpokeEnv;

  knobMeta = envKnobMeta lib "spoke" { } spokeKnobs;

  # Public view of the roster: same tuples, minus the zone UUID (already on the hub's Zone rows).
  # Empty under remoteInfra for the same reason `processes` is — no local bridge exists to name.
  labBridges = lib.optionals (!config.remoteInfra.enable) (
    map (r: {
      inherit (r)
        proc
        zone
        replica
        port
        grpc
        ;
    }) bridgeRoster
  );

  tasks = {
    "spoke:init" = {
      description = "spoke: build apps/zctrl (NestJS) + the device agent via turbo, stage the agent bundle to the per-slot agent dir, create the persistent-storage dir.";
      after = [ "hub:init" ];
      exec = ''
        . "${config.devenv.root}/devenv/lib/with-task-log.sh"
        begin_task_log "spoke:init"
        ${cdRepo "HUB_REPO_PATH"}
        mkdir -p "${spokeEnv.PERSISTENT_STORAGE_PATH}/initrd-builds"
        ${lib.concatMapStringsSep "\n" (name: ''
          mkdir -p "${spokeEnv.PERSISTENT_STORAGE_PATH}/${name}"
          ln -sfn "${spokeEnv.PERSISTENT_STORAGE_PATH}/initrd-builds" "${spokeEnv.PERSISTENT_STORAGE_PATH}/${name}/initrd-builds"
        '') allSpokeNames}
        ${
          if config.spoke.watch then
            ''
              # spoke-watch owns apps/zctrl/dist under watch — it recompiles on every source change, so
              # rebuilding here is redundant AND harmful: turbo rewrites its outputs even on a cache hit,
              # and this task re-runs on every Apply / spoke restart, which `node --watch` answers by
              # SIGTERMing a live, healthy bridge. Build only to seed a cold tree (nothing is running yet
              # to restart); the watcher's initial full pass converges anything the seed left stale.
              [ -s apps/zctrl/dist/main.js ] || pnpm exec turbo run build --filter=zctrl
              # the agent bundle has no watcher, so it must stay fresh every run — but --only keeps turbo
              # off its dependency closure (packages/*/dist, hub:init's output, which the bridge loads).
              # live-agent's build script runs `pnpm gen` itself, so --only drops no codegen.
              pnpm exec turbo run build --filter=live-agent --only
            ''
          else
            # no watcher and no `node --watch`: a dist rewrite reloads nothing, so build both outright.
            "pnpm exec turbo run build --filter=zctrl --filter=live-agent"
        }
        # Build the native afpacket addon (BSD BPF/AF_PACKET) the DHCP server loads; the swc build skips
        # it, so macOS DHCP silently falls back to the unusable dgram :67 path. pnpm exec keeps it hermetic.
        # build/.stamp records what the binary was compiled against: a node upgrade (ABI), an arch switch
        # or an edit to binding.gyp or any src/ file each leave a .node the bridge cannot load, so any
        # drift from it rebuilds.
        afpacket_stamp() { # <addon dir> -> "<node abi>-<uname -m>-<newest source mtime>" for this host and tree
          local f mtime newest=0
          for f in "$1"/binding.gyp "$1"/src/*; do
            mtime=$(stat -c %Y "$f" 2>/dev/null || stat -f %m "$f")
            if [ "$mtime" -gt "$newest" ]; then newest=$mtime; fi
          done
          printf '%s-%s-%s\n' "$(node -p process.versions.modules)" "$(uname -m)" "$newest"
        }
        ensure_afpacket_addon() {
          local dir=apps/zctrl/native/afpacket want have drift
          local have_abi have_arch have_src want_abi want_arch want_src
          want=$(afpacket_stamp "$dir")
          have=$(cat "$dir/build/.stamp" 2>/dev/null || true)
          if [ -f "$dir/build/Release/afpacket.node" ]; then
            if [ "$have" = "$want" ]; then
              return 0
            fi
            # one arm per stamp field, in stamp order
            IFS=- read -r have_abi have_arch have_src <<<"$have"
            IFS=- read -r want_abi want_arch want_src <<<"$want"
            if [ -z "$have" ]; then drift="no stamp"
            elif [ "$have_abi" != "$want_abi" ]; then drift="node abi $have_abi -> $want_abi"
            elif [ "$have_arch" != "$want_arch" ]; then drift="arch $have_arch -> $want_arch"
            else drift="source mtime $have_src -> $want_src"
            fi
            echo "afpacket addon stale ($drift), rebuilding"
          fi
          rm -f "$dir/build/.stamp"
          if ( cd "$dir" && pnpm exec node-gyp rebuild ); then
            printf '%s\n' "$want" >"$dir/build/.stamp"
          else
            echo "WARN: afpacket addon build failed — macOS network.dhcp mode needs it (bridge DHCP receive)"
          fi
        }
        ensure_afpacket_addon
        mkdir -p "${paths.agent}"
        ln -sf "$PWD/apps/live-agent/dist/main.js" "${paths.agent}/main.js"
        ln -sf "$PWD/apps/live-agent/systemd/brokkr-bridge-agent.service" "${paths.agent}/brokkr-bridge-agent.service"
      '';
    };
  }
  # Linux binds :67/:69 only with cap_net_bind_service, and AF_PACKET needs cap_net_raw. A failure
  # leaves the wrapper absent, so the spoke runs plain node without DHCP instead of not starting.
  // lib.optionalAttrs pkgs.stdenv.isLinux {
    "spoke:cap" = {
      description = "Linux: write the ambient-cap node wrapper the spoke runs under (setpriv + setcap via the privileged sim helper), so DHCP can bind :67.";
      exec = ''
        . "${config.devenv.root}/devenv/lib/with-task-log.sh"
        begin_task_log "spoke:cap"
        ${cdRepo "HUB_REPO_PATH"}
        export DEVENV_STATE=${lib.escapeShellArg config.env.DEVENV_STATE}
        export LOCAL_SIM_PRIV_BIN=${lib.escapeShellArg config.env.LOCAL_SIM_PRIV_BIN}
        wrapper=${lib.escapeShellArg spokeEnv.BRIDGE_NODE_BIN}
        if bash apps/local-sim/scripts/tasks/bm-cap-ensure.sh && "$wrapper" -e ""; then
          exit 0
        fi
        rm -f "$wrapper"
        echo "WARN: the spoke will run without cap_net_bind_service, so DHCP cannot bind :67. Run 'task sudo:setup', and check that \$HOME is not mounted nosuid." >&2
      '';
    };
  }
  # Per-zone Redis ACL provisioning for the SQL-seeded sim zones (modules/redis-acl.nix). Sim
  # zones bypass createZone (sql-seed/45-zone.py inserts rows directly), so nothing provisions
  # their ACL users — this task applies each zone's user with the committed deterministic sim
  # password (hash → ZoneRedisCredential, ACL SETUSER → Redis) so the spokes' scoped REDIS_URL
  # works. Idempotent: SETUSER reset + hash upsert converge on the same state every run, and the
  # hub's startup reconcile maintains the same users thereafter.
  // lib.optionalAttrs (aclEnabled && !config.remoteInfra.enable) {
    "redis-acl:seed" = {
      description = "sim redis-acl: provision each seeded zone's brokkr-spoke-<zoneId> ACL user (deterministic non-secret sim password) so spokes can connect with zone-scoped credentials. Idempotent.";
      after = [
        "hub:init"
        "sim:seed"
        "devenv:processes:redis"
      ];
      exec = ''
        set -euo pipefail
        . "${config.devenv.root}/devenv/lib/with-task-log.sh"
        begin_task_log "redis-acl:seed"
        ${cdRepo "HUB_REPO_PATH"}
        ${exportSimTaskEnv}
        export REDIS_URL=${lib.escapeShellArg P.urls.redis}
        # process-compose runs tasks with --ignore-process-deps, so the redis edge above does not wait
        # for Redis to answer, and a failure here stops every launcher that runs this task, Redis included
        for _ in $(seq 60); do
          ${config.services.redis.package}/bin/redis-cli --no-auth-warning -u "$REDIS_URL" ping >/dev/null 2>&1 && break
          sleep 1
        done
        # the zone list sim:seed's 45-zone.py wrote the Zone rows from, so the seeder never looks up a
        # zone the hub has no row for; an eval-time list goes stale once the lab restages fleet.yml
        [ -f "$LOCAL_FLEET_PATH" ] || { echo "no rendered fleet at $LOCAL_FLEET_PATH; sim:seed stages it" >&2; exit 1; }
        zones=$(PYTHONPATH=${lib.escapeShellArg "${config.devenv.root}/apps/local-sim/scripts"} python -c 'from local.schema import require_fleet; print("\n".join(z.name for z in require_fleet().zones))')
        for zone in $zones; do
          echo "→ provisioning Redis ACL user for zone $zone"
          pnpm --silent --filter api seed:sim-redis-acl -- --zone-name "$zone" --password "${simAclPasswordFor "$zone"}"
        done
      '';
    };
  }
  # zone-crypto sim self-enrollment DAG — only when the hub is keyed (the local-dev default; see
  # modules/zone-crypto.nix). Under remoteInfra (gone today) or an explicitly dormant hub, neither
  # task exists and the bridges keep the pre-S1 plaintext path.
  // lib.optionalAttrs (hubKeyed && !config.remoteInfra.enable) {
    # Mint one registration token per zone, AFTER hub-api healthy and BEFORE spoke start (a bridge
    # needs a token to enroll). Runs the hub-side script under the sim env so its
    # LOCAL_SIMULATION_ENABLED gate unlocks. Idempotency is two-layered: `status` skips the task
    # entirely once a zone is enrolled or already holds a live token (so spoke restarts don't
    # re-mint), and `--reuse-file` makes any run that does execute re-emit the existing live token
    # instead of expiring + reminting (the backstop for a run that races past status).
    "zone-crypto:mint-tokens" = {
      description = "sim self-enroll: mint a per-zone registration token (sim-gated, non-interactive) so each bridge enrolls against the LOCAL hub. Re-run-safe: reuses a still-live token (--reuse-file) so the closure's repeat runs don't churn.";
      after = [
        "hub:init"
        "sim:seed"
        "devenv:processes:hub-api"
      ];
      # Skip re-running on spoke restarts WITHOUT ever leaving the bridge unable to re-enroll.
      # process-compose starts each process via `devenv-tasks run --mode all <task>`, which re-runs
      # the whole closure — and the spoke has max_restarts=5, so a flappy fresh boot would re-mint
      # (expiring the prior token) several times. status makes this a no-op ONLY while every zone's
      # token file still holds a LIVE unused token — which both dedupes the restart churn AND keeps
      # a usable token on disk. Deliberately NOT short-circuited on "zone already enrolled": the
      # bridge consumes its token at enroll and MUST re-enroll (with a fresh token) after a Redis
      # cache-miss, so once the on-disk token is consumed/expired this must fail and let exec mint a
      # fresh one. Any concurrent run that slips past status is made harmless by --reuse-file in
      # exec. status errors → not-satisfied → task runs (safe default). node does the hashing.
      status = ''
        ${exportSimTaskEnv}
        ${lib.concatStringsSep "\n" (
          map (z: ''
            f=${lib.escapeShellArg (tokenFileFor z.name)}
            [ -s "$f" ] || exit 1
            tok="$(cat "$f")"
            [ -n "$tok" ] || exit 1
            h="$(node -e 'process.stdout.write(require("crypto").createHash("sha256").update(process.argv[1]).digest("hex"))' "$tok")"
            # zone name reaches the SQL via a shell var (shell-escaped, single quotes pre-doubled)
            # so a quote/metachar in the name can't break out of the literal.
            zn=${lib.escapeShellArg (lib.replaceStrings [ "'" ] [ "''" ] z.name)}
            live="$(psql "$DATABASE_URL" -tAc "SELECT count(*) FROM \"ZoneRegistrationToken\" t JOIN \"Zone\" z ON z.id = t.\"zoneId\" WHERE z.name = '$zn' AND z.\"deletedAt\" IS NULL AND t.\"tokenHash\" = '$h' AND t.\"consumedAt\" IS NULL AND t.\"expiresAt\" > now()" 2>/dev/null || echo 0)"
            [ "$live" = "1" ] || exit 1
          '') annotatedZones
        )}
        exit 0
      '';
      exec = ''
        set -euo pipefail
        . "${config.devenv.root}/devenv/lib/with-task-log.sh"
        begin_task_log "zone-crypto:mint-tokens"
        ${cdRepo "HUB_REPO_PATH"}
        ${exportSimTaskEnv}
        mkdir -p ${lib.escapeShellArg tokenDir}
        ${lib.concatStringsSep "\n" (
          map (z: ''
            echo "→ minting registration token for zone ${z.name}"
            # --reuse-file makes re-runs idempotent: this task runs once per dependent in its
            # devenv-tasks closure (~5x on a fresh `task up`), and each mint expires the prior unused
            # token. Passing the token file lets the script re-emit the SAME token when it is still a
            # live unused row — so repeated runs converge on one stable token instead of churning and
            # expiring the one the bridge froze at launch (the intermittent enroll-410 race).
            #
            # `pnpm --silent` still echoes the "> api@0.0.0 mint:sim-token / > tsx …" run preamble to
            # stdout; strip those `>` lines and blanks so ONLY the minted token reaches the file (the
            # script emits the token as the last stdout line; its own logs go to stderr). A base64url
            # token never starts with `>`. `|| true` keeps `set -e`/pipefail from tripping when grep
            # filters everything out (the already-enrolled path emits no token).
            tok="$(pnpm --silent --filter api mint:sim-token -- --zone-name ${lib.escapeShellArg z.name} --reuse-file ${lib.escapeShellArg (tokenFileFor z.name)} 2>/dev/null \
              | grep -vE '^>|^[[:space:]]*$' | tail -n1 || true)"
            # Empty stdout = already enrolled (no token needed) OR a soft failure; write what we got
            # (the bridge exec only exports a NON-empty file, so an empty drop is a no-op).
            printf '%s' "$tok" > ${lib.escapeShellArg (tokenFileFor z.name)}
          '') annotatedZones
        )}
      '';
    };

    # Seal each sim Server's BMC creds into the DB, AFTER the spokes are up so their async
    # enrollment can complete — the script itself polls each zone's ZoneEnrollment before sealing.
    # Reuses the hub-side X25519 seal-on-write; idempotent (skipIfLivePresent re-seals only a
    # re-keyed zone). Depends on every spoke process being healthy.
    "zone-crypto:seed-bmc" = {
      description = "sim self-enroll: re-seal BMC creds into the DB each up — the VM plane seals sim Servers (seed:sim-bmc), the bare-metal plane seals the commissioned box (seed:baremetal-bmc, skipped if no bmc-creds.json). Polls ZoneEnrollment first. Idempotent.";
      # sim:seed (fleet.nix) creates the Server Device rows this seals against; spokes must be up so
      # their async enrollment can complete (the script also polls ZoneEnrollment before sealing).
      after = [
        "hub:init"
        "sim:seed"
      ]
      ++ map (name: "devenv:processes:${name}") allSpokeNames;
      exec = ''
        set -euo pipefail
        . "${config.devenv.root}/devenv/lib/with-task-log.sh"
        begin_task_log "zone-crypto:seed-bmc"
        ${cdRepo "HUB_REPO_PATH"}
        ${exportSimTaskEnv}
        # The seal needs the hub key, and only the runners of the hub processes inherit it. Without
        # this line the one keyed run can end before the zone enrolls, and no later run can seal.
        export HYDRAOS_HUB_PRIVATE_KEY=${lib.escapeShellArg config.zoneCrypto.hubPrivateKey}
        # Both seals self-skip when their plane's roster in LOCAL_FLEET_PATH is empty, so this body
        # needs no plane branch — an eval-time one churns the tasks.json path every command embeds.
        pnpm --filter api seed:sim-bmc
        # Only guard the bm seal reads no file for: it throws on a missing bmc-creds.json, which is
        # right for the lab Apply / sim:bm:reconcile paths that write creds first.
        creds="$DEVENV_STATE/baremetal/bmc-creds.json"
        if [ -f "$creds" ]; then
          pnpm --filter api seed:baremetal-bmc
        else
          echo "[seed-bmc] no $creds — skipping bare-metal BMC seal (box not yet commissioned)"
        fi
      '';
    };
  };

  # one process per (zone, bridge): the NestJS bridge (apps/zctrl/dist/main.js), plus one shared
  # spoke-watch compiler. Under remoteInfra (dev/stg) no local spoke runs — the deployed dev/stg
  # bridge owns the zone, and a local bridge would compete for the zone's BullMQ leader election
  # and could dispatch ops to real hardware.
  processes = lib.optionalAttrs (!config.remoteInfra.enable) (
    lib.listToAttrs (
      map mkBridge bridgeRoster
      ++ lib.optionals telegrafEnabled (map mkTelegraf bridgeRoster)
      ++ lib.optionals telegrafEnabled (map mkTelegrafManager bridgeRoster)
    )
    // lib.optionalAttrs config.spoke.watch {
      # ONE watch compiler for all bridges (they share apps/zctrl/dist; per-bridge watch
      # would race N compilers on one outDir). build:watch skips the outDir clean so the initial
      # pass never rips dist out from under the already-running bridges.
      spoke-watch = {
        after = [ "spoke:init" ];
        process-compose = {
          namespace = "spoke";
          description = "Bridge build watcher";
        };
        exec = ''
          ${cdRepo "HUB_REPO_PATH"}
          exec pnpm --filter zctrl build:watch
        '';
        restart.on = "on_failure";
      };
    }
  );
}
