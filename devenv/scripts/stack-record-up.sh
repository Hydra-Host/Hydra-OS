#!/usr/bin/env bash
# The tail every bring-up runs after `devenv up -d`: wait for process-compose to listen, then record
# the supervisor pid in the slot registry and stamp the slot the eval rendered (the stamp is what
# stack-claim.sh's drift guard compares against). Recording never fails the bring-up: the stack is
# already up by then.
#
# usage: stack-record-up.sh   (inside the devenv shell; reads DEVENV_ROOT, DEVENV_STATE, PC_SOCKET_PATH)
set -u
: "${DEVENV_ROOT:?DEVENV_ROOT unset — run inside the devenv shell}"
: "${DEVENV_STATE:?DEVENV_STATE unset — run inside the devenv shell}"
registry="$(cd "$(dirname "${BASH_SOURCE[0]}")/../lib" && pwd)/stack-registry.sh"
# same resolution order as stack-reconcile.sh / with-task-log.sh
sock="${PC_SOCKET_PATH:-${DEVENV_RUNTIME:-}/pc.sock}"

# `devenv up -d` returns before process-compose is listening
for _ in $(seq 1 60); do
  [ -S "$sock" ] && process-compose -U -u "$sock" process list -o json >/dev/null 2>&1 && break
  sleep 1
done

# the pc-supervisor pid, NOT $$: the caller's shell exits right after
cd "$DEVENV_ROOT" &&
  bash "$registry" refresh-pid "$(cat "$DEVENV_ROOT/.devenv/processes.pid" 2>/dev/null || echo 0)" "$DEVENV_ROOT" &&
  devenv eval stack.slot 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["stack.slot"])' >"$DEVENV_STATE/stack-slot-applied" || true
