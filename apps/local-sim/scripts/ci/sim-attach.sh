#!/usr/bin/env bash
# Sim devices for a hub on another host: the shipped zone controller stack + libvirt
# device VMs with their virtual BMCs, attached to a hub this host does not run (a preview
# or an rc on Nomad). Needs a KVM host with the devenv toolchain. No hub, no hub database,
# no seed: the zone controller enrolls with a registration token, and the hub scans and
# commissions the devices itself. Slot rules are those of sim-e2e-hybrid.sh.
#
# Usage: sim-attach.sh [up|down|overlay]   (default: up; overlay prints the devenv.local.nix)
#   ATTACH_HUB_URL             base URL of the hub (https://...), reachable from this host and its VMs
#   ATTACH_ZONE_ID             UUID of the zone on that hub
#   ATTACH_REGISTRATION_TOKEN  unused registration token of that zone
#   ATTACH_REDIS_URL           rediss:// URL of the hub Redis with the ACL user of the zone;
#                              percent-encode a password character outside A-Z a-z 0-9 . _ -
#   ATTACH_ZCTRL_IMAGE, ATTACH_TELEGRAF_MANAGER_IMAGE
#                              images to run; unset = build both from this checkout
#   ATTACH_NODE_COUNT          device VMs (default 1)
#   ATTACH_BUILD_CONCURRENCY   turbo tasks at one time for the package build; set it on a host
#                              with a memory limit (unset = the turbo default)
#   SIM_DISCOVERY_CACHE=<dir>  pre-staged full-flavor discovery set; unset = sync from asset host
set -uo pipefail

REPO="${CI_PROJECT_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)}"
BRIDGE_DIR="${REPO}/fixtures/docker-compose/bridge"
SIM_SSH_KEY="${SIM_SSH_KEY:-${HOME}/.ssh/id_ed25519}"
LIVE_VERSION="${SIM_BROKKR_LIVE_VERSION:-1.1.8}"
DISCOVERY_BASE_URL="${SIM_DISCOVERY_BASE_URL:-https://brokkr.assets.hydrahost.com/brokkr-live}"
OS_LAYER_URL="${SIM_OS_LAYER_URL:-https://brokkr.assets.hydrahost.com/os-layers/blobs}"
NODE_COUNT="${ATTACH_NODE_COUNT:-1}"

_ts() { date -u '+%F %T'; }
log() { printf '[%sZ] sim-attach: %s\n' "$(_ts)" "$*"; }
err() { printf '[%sZ] sim-attach ERROR: %s\n' "$(_ts)" "$*" >&2; }

SLOT="${SIM_SLOT:-${CI_CONCURRENT_ID:-0}}"
case "${SLOT}" in
'' | *[!0-9]*)
  err "SIM_SLOT must be a non-negative integer (got '${SLOT}')"
  exit 1
  ;;
esac
if [ "${SLOT}" -gt 32 ]; then
  err "slot ${SLOT} out of range (0..32)"
  exit 1
fi
BRIDGE_PORT=$((8000 + SLOT))
GRPC_PORT=$((9082 + SLOT))
TELEGRAF_MANAGER_PORT=$((8090 + SLOT))
DATA_CIDR="192.168.$((200 + SLOT)).0/24"
BMC_CIDR="192.168.$((105 + SLOT)).0/24"
DATA_GW="192.168.$((200 + SLOT)).1"
DATA_BRIDGE="br-hydraos"
[ "${SLOT}" -gt 0 ] && DATA_BRIDGE="br-hydraos-s${SLOT}"
# A bridge with no port has no carrier, and the VMs of an attach stay off until the hub
# powers them on. The dummy port holds the carrier, so the zone controller serves DHCP there.
CARRIER_LINK="dmy-hydraos-s${SLOT}"
FLEET_LOG="${REPO}/sim-fleet-s${SLOT}.log"
FLEET_PID="${REPO}/sim-fleet-s${SLOT}.pid"
DOM_RE="^s${SLOT}-"
[ "${SLOT}" = 0 ] && DOM_RE="^(s0-|cpu-)"
TAG="attach-s${SLOT}"
LOCAL_STATE="${SIM_LOCAL_STATE:-${HOME}/.local/share/local-sim-s${SLOT}}"

# shellcheck disable=SC1091
[ -e /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh ] &&
  . /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.sh
export PATH="${HOME}/.nix-profile/bin:${PATH}"
export DOCKER_HOST="${ATTACH_DOCKER_HOST:-unix:///var/run/docker.sock}"
export NODE_ENV=development

# HUB_DATABASE_URL is empty on purpose: fleet.py then asks no hub database for device ids.
SLOT_ENV="export LOCAL_STATE='${LOCAL_STATE}' \
BRIDGE_ENDPOINT='http://127.0.0.1:${BRIDGE_PORT}' BRIDGE_REDIS_URL='' HUB_DATABASE_URL='' \
SIM_HUB_URL='${ATTACH_HUB_URL:-}' SIM_BRIDGE_URL='http://127.0.0.1:${BRIDGE_PORT}' \
SIM_SLOT='${SLOT}';"
if [ -x /usr/bin/qemu-system-x86_64 ]; then
  SLOT_ENV="${SLOT_ENV} export LOCAL_QEMU_EMULATOR=/usr/bin/qemu-system-x86_64;"
fi

# The devenv.local.nix of an attach. The `overlay` verb prints it, so a test can render the fleet from it.
render_overlay() {
  local first i
  case "${NODE_COUNT}" in
  '' | *[!0-9]*)
    err "ATTACH_NODE_COUNT must be a positive integer (got '${NODE_COUNT}')"
    return 1
    ;;
  esac
  first="cpu"
  [ "${SLOT}" -gt 0 ] && first="s${SLOT}-cpu"
  {
    echo '{ ... }:'
    echo '{'
    printf '  stack.slot = %s;\n' "${SLOT}"
    printf '  stack.fleetNodeCount = %s;\n' "${NODE_COUNT}"
    for ((i = 1; i <= NODE_COUNT; i++)); do
      # seed none: the hub has no row for the node, so the fleet leaves the VM off and the
      # hub powers it on through the virtual BMC when it commissions the device.
      printf '  fleet.zones."sim-zone".nodes."%s-%s".seed = "none";\n' "${first}" "${i}"
      printf '  fleet.zones."sim-zone".nodes."%s-%s".memory_mb = %s;\n' "${first}" "${i}" "${SIM_NODE_MEMORY_MB:-12288}"
    done
    # Slot 0 has four fixed nodes and does not read fleetNodeCount, so the rest are disabled here.
    if [ "${SLOT}" = 0 ]; then
      for ((i = NODE_COUNT + 1; i <= 4; i++)); do
        printf '  fleet.zones."sim-zone".nodes."cpu-%s".enable = false;\n' "${i}"
      done
    fi
    echo '}'
  }
}

denv() { (cd "${REPO}" && devenv shell -- bash -c "${SLOT_ENV} $1"); }

down() {
  log "down (slot ${SLOT})"
  if [ -f "${FLEET_PID}" ]; then
    kill -TERM "$(cat "${FLEET_PID}")" 2>/dev/null || true
    sleep 3
    rm -f "${FLEET_PID}"
  fi
  denv "python -m local.fleet down" >/dev/null 2>&1 || true
  if command -v virsh >/dev/null 2>&1; then
    for dom in $(virsh -c qemu:///system list --all --name 2>/dev/null | grep -E "${DOM_RE}" || true); do
      virsh -c qemu:///system destroy "${dom}" >/dev/null 2>&1 || true
      virsh -c qemu:///system undefine "${dom}" --nvram >/dev/null 2>&1 || true
    done
  fi
  (cd "${BRIDGE_DIR}" && docker compose down -v) >/dev/null 2>&1 || true
  sudo ip link del "${CARRIER_LINK}" >/dev/null 2>&1 || true
  sudo ip link del "${DATA_BRIDGE}" >/dev/null 2>&1 || true
  rm -f "${BRIDGE_DIR}/.env" "${BRIDGE_DIR}/docker-compose.override.yml" \
    "${REPO}/devenv.local.nix" >/dev/null 2>&1 || true
}

require() {
  local name="$1" allowed="$2" value="${!1:-}"
  if [ -z "${value}" ]; then
    err "${name} is required"
    exit 1
  fi
  case "${value}" in
  *[!${allowed}]*)
    err "${name} holds a character outside ${allowed}"
    exit 1
    ;;
  esac
}

wait_healthy() {
  local svc="$1" tries="$2" i st
  for ((i = 1; i <= tries; i++)); do
    st="$(cd "${BRIDGE_DIR}" && docker compose ps -a --format '{{.Service}} {{.Status}}' 2>/dev/null | grep "^${svc} " || true)"
    case "${st}" in
    *healthy*) return 0 ;;
    *Exited*)
      err "${svc} exited early:"
      (cd "${BRIDGE_DIR}" && docker compose logs "${svc}" --tail 40)
      return 1
      ;;
    esac
    sleep 5
  done
  err "${svc} not healthy after $((tries * 5))s"
  return 1
}

up() {
  # Each value goes into generated compose YAML, an env file, or a `bash -c` string, so its
  # charset is closed: no quote, no newline, no shell or compose metacharacter.
  require ATTACH_HUB_URL 'A-Za-z0-9.:/_-'
  require ATTACH_ZONE_ID 'a-f0-9-'
  require ATTACH_REGISTRATION_TOKEN 'A-Za-z0-9_-'
  require ATTACH_REDIS_URL 'A-Za-z0-9.:/_@%-'
  require NODE_COUNT '0-9'
  require SIM_SSH_KEY 'A-Za-z0-9/._-'
  require LOCAL_STATE 'A-Za-z0-9/._-'
  require LIVE_VERSION 'A-Za-z0-9._-'
  require DISCOVERY_BASE_URL 'A-Za-z0-9.:/_-'
  require OS_LAYER_URL 'A-Za-z0-9.:/_-'
  case "${ATTACH_REDIS_URL}" in
  rediss://*) ;;
  *)
    err "ATTACH_REDIS_URL must be a rediss:// URL: the zone controller refuses plaintext Redis to a remote host"
    exit 1
    ;;
  esac
  for f in "${SIM_SSH_KEY}" "${SIM_SSH_KEY}.pub"; do
    [ -f "${f}" ] || {
      err "SIM_SSH_KEY material missing: ${f}"
      exit 1
    }
  done
  if [ -n "${SIM_DISCOVERY_CACHE:-}" ]; then
    require SIM_DISCOVERY_CACHE 'A-Za-z0-9/._-'
    case "$(uname -m)" in aarch64 | arm64) arch=arm64 ;; *) arch=amd64 ;; esac
    for f in vmlinuz initrd.img brokkr-discovery.iso; do
      [ -s "${SIM_DISCOVERY_CACHE}/${arch}/${f}" ] || {
        err "SIM_DISCOVERY_CACHE='${SIM_DISCOVERY_CACHE}' lacks ${arch}/${f}"
        exit 1
      }
    done
  fi

  down
  log "repo=${REPO} hub=${ATTACH_HUB_URL} zone=${ATTACH_ZONE_ID} slot=${SLOT} nodes=${NODE_COUNT} (data ${DATA_CIDR}, bmc ${BMC_CIDR})"

  render_overlay >"${REPO}/devenv.local.nix" || return 1

  build_concurrency=""
  if [ -n "${ATTACH_BUILD_CONCURRENCY:-}" ]; then
    require ATTACH_BUILD_CONCURRENCY '0-9'
    build_concurrency="--concurrency=${ATTACH_BUILD_CONCURRENCY}"
  fi
  log "workspace install + build workspace packages + live-agent"
  denv "pnpm install --frozen-lockfile \
    && pnpm --filter @repo/database db:generate \
    && pnpm turbo run build ${build_concurrency} --filter='./packages/*' --filter=live-agent" || return 1

  zctrl_image="${ATTACH_ZCTRL_IMAGE:-}"
  telegraf_image="${ATTACH_TELEGRAF_MANAGER_IMAGE:-}"
  if [ -z "${zctrl_image}" ] || [ -z "${telegraf_image}" ]; then
    log "build the zone controller and telegraf-manager images from this checkout"
    zctrl_image="brokkr-bridge:${TAG}"
    telegraf_image="brokkr-telegraf-manager:${TAG}"
    docker build -q -f "${REPO}/apps/zctrl/Dockerfile" -t "${zctrl_image}" "${REPO}" || return 1
    docker build -q -f "${REPO}/apps/telegraf-manager/Dockerfile" -t "${telegraf_image}" "${REPO}" || return 1
  else
    require zctrl_image 'A-Za-z0-9.:/_@-'
    require telegraf_image 'A-Za-z0-9.:/_@-'
  fi

  log "host paths (fleet.yaml + /opt/brokkr)"
  { sudo mkdir -p /opt/brokkr && sudo chown "$(id -u):$(id -g)" /opt/brokkr; } || return 1
  if [ "$(uname -s)" = "Linux" ]; then
    sudo chmod o+x "${HOME}" || return 1
  fi
  # shellcheck disable=SC2016
  denv 'mkdir -p "$(dirname "$LOCAL_FLEET_PATH")" && cp -f "$LOCAL_FLEET_SOURCE" "$LOCAL_FLEET_PATH"' || return 1

  if [ "$(uname -s)" = "Linux" ]; then
    log "data bridge ${DATA_BRIDGE} with carrier ${CARRIER_LINK}"
    sudo ip link add "${DATA_BRIDGE}" type bridge 2>/dev/null || true
    sudo ip addr add "${DATA_GW}/24" dev "${DATA_BRIDGE}" 2>/dev/null || true
    sudo ip link set "${DATA_BRIDGE}" up || return 1
    sudo ip link add "${CARRIER_LINK}" type dummy 2>/dev/null || true
    sudo ip link set "${CARRIER_LINK}" master "${DATA_BRIDGE}" || return 1
    sudo ip link set "${CARRIER_LINK}" up || return 1
  fi

  # The at-rest key seals the device secrets of this attach. Each `up` enrolls again with a
  # new token, so each `up` takes a new key.
  at_rest="$(head -c 32 /dev/urandom | base64)" || return 1

  log "zone controller up (network_mode: host)"
  (
    umask 077
    cat >"${BRIDGE_DIR}/.env" <<EOF
COMPOSE_PROJECT_NAME=attach${SLOT}-bridge
HYDRAOS_ZCTRL_IMAGE=${zctrl_image}
BROKKR_TELEGRAF_MANAGER_IMAGE=${telegraf_image}
BRIDGE_PORT=${BRIDGE_PORT}
TELEGRAF_MANAGER_PORT=${TELEGRAF_MANAGER_PORT}
REDIS_URL=${ATTACH_REDIS_URL}
BROKKR_ZONE_ID=${ATTACH_ZONE_ID}
BRIDGE_SYNC_ENABLED=false
BRIDGE_AT_REST_KEY=${at_rest}
METRICS_REMOTE_WRITE_USERNAME=metrics
METRICS_REMOTE_WRITE_PASSWORD=unused
BRIDGE_URL=http://${DATA_GW}:${BRIDGE_PORT}
EOF
    {
      echo "services:"
      echo "  brokkr-bridge:"
      echo "    network_mode: host"
      echo "    environment:"
      echo "      GRPC_INTERNAL_PORT: '${GRPC_PORT}'"
      echo "      GRPC_EXTERNAL_PORT: '${GRPC_PORT}'"
      echo "      TFTP_ENABLED: 'false'"
      echo "      OS_LAYER_URL: '${OS_LAYER_URL}'"
      echo "      GRPC_INSECURE: 'true'"
      echo "      BRIDGE_HOSTNAME: '${DATA_GW}'"
      echo "      BRIDGE_SSH_PRIVKEY_PATH: '/brokkr-ssh/id_ed25519'"
      echo "      BROKKR_HUB_URL: '${ATTACH_HUB_URL}'"
      echo "      BROKKR_REGISTRATION_TOKEN: '${ATTACH_REGISTRATION_TOKEN}'"
      if [ -n "${SIM_DISCOVERY_CACHE:-}" ]; then
        echo "      BRIDGE_SYNC_ENABLED: 'false'"
      else
        echo "      BRIDGE_SYNC_ENABLED: 'true'"
        echo "      BROKKR_LIVE_VERSION: '${LIVE_VERSION}'"
        echo "      DISCOVERY_BASE_URL: '${DISCOVERY_BASE_URL}'"
      fi
      echo "    volumes:"
      echo "      - '${SIM_SSH_KEY}:/brokkr-ssh/id_ed25519:ro'"
      echo "      - '${SIM_SSH_KEY}.pub:/brokkr-ssh/id_ed25519.pub:ro'"
      if [ -n "${SIM_DISCOVERY_CACHE:-}" ]; then
        echo "      - '${SIM_DISCOVERY_CACHE}:/brokkr/brokkr-live/full'"
      fi
    } >"${BRIDGE_DIR}/docker-compose.override.yml"
  ) || return 1
  (cd "${BRIDGE_DIR}" && docker compose up -d) || {
    err "zone controller compose up failed"
    return 1
  }
  wait_healthy brokkr-bridge 240 || return 1

  log "fleet init"
  denv "set -o pipefail; python -m local.fleet init" || return 1

  log "fleet up (supervised, background)"
  denv "setsid bash -c 'nohup python -m local.fleet up --supervise >${FLEET_LOG} 2>&1 & echo \$! >\"${FLEET_PID}\"'" || return 1

  # The VMs of an attach stay off, so the readiness flag is a hint here and not a gate.
  # shellcheck disable=SC2016
  denv 'for _ in $(seq 1 12); do python -m local.status --ready >/dev/null 2>&1 && exit 0; sleep 5; done; exit 1' ||
    log "fleet readiness flag not set; the tail of ${FLEET_LOG} follows"
  tail -n 20 "${FLEET_LOG}" || true

  log "attached. On the hub, zone ${ATTACH_ZONE_ID} needs these IPAM objects before a scan (the seeded zone of a preview has them for slot 0):"
  log "  management prefix ${BMC_CIDR} (the virtual BMCs start at .10)"
  log "  provisioning prefix ${DATA_CIDR}, gateway ${DATA_GW}, a DHCP pool, DHCP mode AUTHORITATIVE"
}

case "${1:-up}" in
up)
  if ! up; then
    err "attach failed"
    exit 1
  fi
  ;;
down) down ;;
overlay) render_overlay ;;
*)
  err "usage: sim-attach.sh [up|down|overlay]"
  exit 1
  ;;
esac
