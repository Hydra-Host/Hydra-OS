{
  pkgs,
  lib,
  config,
  ...
}:

# Simulated NVIDIA UFM for the InfiniBand partition plugin, OPT-IN and off by default —
# `ufmSim.enable = false` contributes only UFM_SIM_ENABLED=false, so a normal `task up` runs as before.
#
# On: the `ufm-sim` process serves the plugin's in-memory stub UFM (packages/plugins/ufm/test/stub-ufm)
# over https with a self-signed certificate kept in stateDir; the hub runs the ufm plugin with a
# P_Key range for the primary sim zone (modules/hub.nix); every bridge runs its partition sagas
# against ufm-sim with UFM_CA_FILE pinned to that certificate, so TLS verification stays on
# (modules/spoke.nix); the seed types the primary zone INFINIBAND / BROKKR-managed and names each
# VM's IB port mlx5_0, which is the only name the plugin reads GUIDs from (sql-seed/50, 54).
#
# Turn it on in devenv.local.nix or stack.local.nix (`ufmSim.enable = true;`) or from the control
# center's knob catalog. `BROKKR_CFG_ufmSim__enable=true task up` also turns it on; the pin stays in
# env.local.nix only until the next `task up` or direnv load with the variable unset, so for a setting
# that stays use devenv.local.nix, stack.local.nix or the knob catalog.
let
  cfg = config.ufmSim;
  P = (import ./ports.nix).fromConfig config;
  # the values reach env lists unquoted, so each option refuses a newline or quote, as ports.nix does
  inherit ((import ./ports.nix)) refuse safeSecret;
  Z = (import ./zones.nix) { inherit lib; };
  inherit ((import ./lib.nix)) cdRepo;
  url = "https://${P.hosts.loopback}:${toString P.ports.ufmSim}";
  # The plugin is withheld from the public mirror: there the knob is read-only, so neither the control
  # center nor an env pin can turn it on, and a Nix file that does fails loudly instead of half-wiring
  # the stack. A throw inside a value, not around the mkIf body: the module system reads that body's
  # attribute names even while the knob is off.
  pluginDir = "packages/plugins/ufm";
  stubRel = "test/stub-ufm/serve.ts";
  pluginPresent = builtins.pathExists (../.. + "/${pluginDir}/${stubRel}");
  requirePlugin =
    value:
    if pluginPresent then
      value
    else
      throw "ufmSim.enable: this tree has no ${pluginDir}, which the simulated UFM serves from; turn the knob off";
  # tsx resolves @repo/utils through its built dist, which hub:init produces.
  simEnv = ''
    ${cdRepo "HUB_REPO_PATH"}
    cd ${pluginDir}
    export UFM_SIM_OPENSSL=${pkgs.openssl}/bin/openssl
  '';
in
{
  options.ufmSim = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = false;
      example = true;
      description = "Whether to enable the simulated UFM (ufm-sim process) and the ufm InfiniBand partition plugin on the sim hub and bridges. Needs the ufm plugin (packages/plugins/ufm), which the public repository does not ship; without it the knob is read-only.";
    };
    stateDir = lib.mkOption {
      type = lib.types.str;
      default = "${config.env.DEVENV_STATE}/ufm-sim";
      apply = refuse "ufmSim.stateDir" "[A-Za-z0-9/._~ +@-]+";
      description = "Directory holding the sim UFM's self-signed certificate and key, generated on first start.";
    };
    username = lib.mkOption {
      type = lib.types.str;
      default = "sim-ufm-admin";
      apply = safeSecret "ufmSim.username";
      description = "Basic-auth user of the sim UFM. Not a secret: the sim UFM holds no real fabric.";
    };
    password = lib.mkOption {
      type = lib.types.str;
      default = "sim-ufm-password-nonsecret";
      apply = safeSecret "ufmSim.password";
      description = "Basic-auth password of the sim UFM. Not a secret: the sim UFM holds no real fabric.";
    };
    zoneId = lib.mkOption {
      type = lib.types.str;
      default = Z.zoneUuid 0;
      readOnly = true;
      description = "The zone the ufm plugin manages. Reaches the hub as the UFM_PKEY_RANGES zone and the seed as UFM_SIM_ZONE_ID, which 54-infiniband.py types INFINIBAND / BROKKR-managed; the primary sim zone by default.";
    };
    pkeyRange = lib.mkOption {
      type = lib.types.str;
      default = "0x1000-0x10ff";
      apply = refuse "ufmSim.pkeyRange" "0x[0-9a-fA-F]{1,4}-0x[0-9a-fA-F]{1,4}";
      description = "P_Key range the hub allocates from in the sim zone (UFM_PKEY_RANGES).";
    };
    url = lib.mkOption {
      type = lib.types.str;
      default = url;
      readOnly = true;
      description = "https URL the bridges reach the sim UFM at (UFM_URLS).";
    };
    caFile = lib.mkOption {
      type = lib.types.str;
      default = "${cfg.stateDir}/ufm-sim.crt";
      readOnly = true;
      description = "The sim UFM's certificate, which the bridges trust as UFM_CA_FILE.";
    };
  };

  # Outside the mkIf on purpose: the catalog must carry the knob while the sim is off, which is
  # exactly when an operator wants to turn it on.
  config = lib.mkMerge [
    {
      knobMeta."ufmSim.enable" = {
        label = "UFM sim";
        group = "Networking";
        editable = pluginPresent;
      };
      # Defined while off too: a shell evaluated with the knob on hands its UFM_SIM_* to every process a
      # later knob-off bring-up starts, and only an explicit false outranks that inherited true.
      env.UFM_SIM_ENABLED = if cfg.enable then requirePlugin "true" else "false";
    }
    (lib.mkIf cfg.enable {
      # The control center reads these (the scenarios read ufm-sim through it); the seed reads UFM_SIM_ENABLED and
      # UFM_SIM_ZONE_ID (54-infiniband.py types that zone), so the zone choice is made once, here.
      env = {
        UFM_SIM_URL = cfg.url;
        UFM_SIM_CA_FILE = cfg.caFile;
        UFM_SIM_USERNAME = cfg.username;
        UFM_SIM_PASSWORD = cfg.password;
        UFM_SIM_ZONE_ID = cfg.zoneId;
      };

      # A task, not the process start, so the certificate exists before any bridge reads UFM_CA_FILE at boot.
      tasks."ufm-sim:cert" = {
        description = "ufm-sim: generate the sim UFM's self-signed certificate into ufmSim.stateDir once (kept across restarts).";
        after = [ "hub:init" ];
        status = "[ -s ${lib.escapeShellArg cfg.caFile} ]";
        exec = ''
          set -euo pipefail
          ${simEnv}
          export UFM_SIM_STATE_DIR=${lib.escapeShellArg cfg.stateDir}
          pnpm exec tsx ${stubRel} --init-cert
        '';
      };

      processes.ufm-sim = {
        after = [ "ufm-sim:cert" ];
        process-compose = {
          namespace = "spoke";
          description = "Simulated UFM";
          environment = [
            "UFM_SIM_STATE_DIR=${cfg.stateDir}"
            "UFM_SIM_HOST=${P.hosts.loopback}"
            "UFM_SIM_PORT=${toString P.ports.ufmSim}"
          ];
        };
        # node itself, not pnpm or the tsx cli: a wrapper in between keeps SIGTERM from reaching the listener on macOS.
        exec = ''
          ${simEnv}
          exec node --import tsx ${stubRel}
        '';
        # https only, so an exec probe that trusts the sim certificate rather than an http.get.
        ready = {
          exec = "${pkgs.curl}/bin/curl -fsS --cacert ${lib.escapeShellArg cfg.caFile} ${cfg.url}/sim/health";
          initial_delay = 2;
          period = 2;
          probe_timeout = 5;
          failure_threshold = 30;
        };
        restart.on = "on_failure";
      };
    })
  ];
}
