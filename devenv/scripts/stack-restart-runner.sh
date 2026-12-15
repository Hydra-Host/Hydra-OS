#!/usr/bin/env bash
# the cockpit's stack recreate, run where no supervised process is its ancestor (a service manager, or
# init after a double fork), so the stack-down it starts cannot kill it. It sources the job file the
# lab wrote, owns lab-restart.json's runnerPid/launcher/phase/exitCode from then on, and holds the
# checkout's restart claim in the host registry so a concurrent stack-up waits instead of racing it.
# usage: stack-restart-runner.sh <job-file> <launchctl|systemd-run|fork> [launchd-label]
set -u

usage='usage: stack-restart-runner.sh <job-file> <launchctl|systemd-run|fork> [launchd-label]'
job=${1:?$usage}
launcher=${2:?$usage}
label=${3:-}
case "$launcher" in
launchctl | systemd-run | fork) ;;
*)
  echo "$usage" >&2
  exit 64
  ;;
esac

# launchctl submit keeps its job alive across exits, so every way out deregisters it
forget_launchd_job() {
  if [ -n "$label" ]; then launchctl remove "$label" >/dev/null 2>&1 || true; fi
}

# single-shot: a launchd respawn, or a second launcher that also got through, finds the job consumed
if [ ! -f "$job" ]; then
  forget_launchd_job
  exit 0
fi
# shellcheck disable=SC1090
. "$job"
rm -f "$job"
: "${LAB_RESTART_MARKER:?the job file names no marker}"
cd "${LAB_RESTART_CWD:-.}" || exit 1
exec >>"${LAB_RESTART_LOG:-/dev/null}" 2>&1

. "$(dirname "${BASH_SOURCE[0]}")/../lib/stack-registry.sh"

marker_set() { # <json-patch>
  python3 - "$LAB_RESTART_MARKER" "$1" <<'EOF'
import json, os, sys
path, patch = sys.argv[1:3]
# a marker the lab already cleared stays cleared: a bare patch would not parse as a marker anyway
if not os.path.exists(path):
    sys.exit(0)
try:
    with open(path) as fh:
        data = json.load(fh)
except (OSError, ValueError):
    data = {}
# a marker another restart wrote after the lab abandoned this runner is not ours to stamp
if data.get("runId") != os.environ.get("LAB_RESTART_RUN_ID"):
    sys.exit(0)
data.update(json.loads(patch))
tmp = f"{path}.runner.tmp"
with open(tmp, "w") as fh:
    json.dump(data, fh)
os.replace(tmp, path)
EOF
}

enter() { # <phase>
  marker_set "{\"phase\": \"$1\"}"
  echo "→ stack-restart: $1"
}

# the key stack-up's in-flight wait looks up, which a reslot's change of slot leaves unchanged
checkout=${DEVENV_ROOT:-}
on_exit() {
  if [ -n "$checkout" ]; then stack_registry_restart_end "$checkout" "$$" || true; fi
  forget_launchd_job
}
trap on_exit EXIT
# stack-up below is this runner's own bring-up, so the in-flight wait must not block it
export STACK_RESTART_RUNNER_PID=$$
if [ -n "$checkout" ]; then stack_registry_restart_begin "$checkout" "$$" || true; fi
marker_set "{\"runnerPid\": $$, \"launcher\": \"$launcher\"}"
echo "→ stack-restart: $(date) wipe=${LAB_RESTART_WIPE:-none} via $launcher (pid $$)"

# the lab returns its HTTP response before the teardown starts
sleep 2
wipe_rc=0
failed_phase=
case "${LAB_RESTART_WIPE:-}" in
'')
  enter down
  stack-down
  ;;
stack-wipe-data)
  enter down
  # stack-down's body is `|| true` throughout, so only stack-await-down proves the datastores stopped
  stack-down
  if stack-await-down; then
    enter wipe
    stack-wipe-data || {
      wipe_rc=$?
      failed_phase=wipe
    }
  else
    wipe_rc=$?
    failed_phase=down
  fi
  ;;
stack-reset | stack-purge | stack-reslot)
  # each carries its own down (reslot also its old slot's teardown) — never double it
  enter wipe
  "$LAB_RESTART_WIPE" || {
    wipe_rc=$?
    failed_phase=wipe
  }
  ;;
*)
  echo "stack-restart: unknown wipe '${LAB_RESTART_WIPE}'" >&2
  marker_set '{"exitCode": 64}'
  exit 64
  ;;
esac

# runs whatever the wipe did: a refused wipe must never leave the operator without a cockpit
enter up
up_log=$(mktemp "${TMPDIR:-/tmp}/stack-restart-up.XXXXXX")
bring_up() {
  (
    set -o pipefail
    STACK_UP_NO_RECONCILE=1 stack-up 2>&1 | tee "$up_log"
  )
}
up_rc=0
bring_up || up_rc=$?
# the down phase can return while the old postgres (or TIME_WAIT) holds its port and strict-ports refuses;
# the same bring-up then succeeds (!1446). install.sh's explain_step_failure matches this wording too.
if [ "$up_rc" != 0 ] && grep -q 'Port [0-9]* is already in use' "$up_log"; then
  echo "→ stack-restart: a datastore port was still held; retrying the bring-up once in ${STACK_RESTART_UP_RETRY_DELAY:-15}s"
  sleep "${STACK_RESTART_UP_RETRY_DELAY:-15}"
  up_rc=0
  bring_up || up_rc=$?
fi
rm -f "$up_log"
if [ "$up_rc" = 0 ]; then
  enter reconcile
  reconcile_rc=0
  RECONCILE_INCLUDE_CC=1 stack-reconcile || reconcile_rc=$?
  . "$(dirname "${BASH_SOURCE[0]}")/../lib/stack-readiness.sh"
  # a not-ready stack is still a finished recreate: the lab's own readiness verdict decides the run
  stack_readiness_report "$reconcile_rc" || true
fi

# a refused wipe outranks the bring-up, or it would read as a clean recreation
if [ "$wipe_rc" != 0 ]; then
  rc=$wipe_rc
else
  rc=$up_rc
  if [ "$up_rc" != 0 ]; then failed_phase=up; fi
fi
final=${failed_phase:-reconcile}
marker_set "{\"phase\": \"$final\", \"exitCode\": $rc}"
echo "→ stack-restart: finished in phase $final, exit $rc"
exit "$rc"
