
setup() {
  cd "$BATS_TEST_DIRNAME/../.."
  . devenv/lib/bats-helpers.bash
  export DEVENV_ROOT="$PWD"
  isolated_state
  WTA=$(mktemp -d); WTB=$(mktemp -d); WTC=$(mktemp -d)
  . devenv/lib/stack-registry.sh
}

teardown() {
  rm -rf "$WTA" "$WTB" "$WTC"
}

@test "auto-claim picks the lowest free slot" {
  run stack_registry_claim auto "$WTA" /tmp/devenv-aaa
  [ "$status" -eq 0 ] && [ "$output" = 0 ]
  run stack_registry_claim auto "$WTB" /tmp/devenv-bbb
  [ "$status" -eq 0 ] && [ "$output" = 1 ]
}

@test "claim is idempotent for the owner" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  run stack_registry_claim auto "$WTA" /tmp/devenv-aaa
  [ "$status" -eq 0 ] && [ "$output" = 0 ]
  run stack_registry_claim 0 "$WTA" /tmp/devenv-aaa
  [ "$status" -eq 0 ]
}

@test "owning one slot while requesting another points at reslot" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  run stack_registry_claim 3 "$WTA" /tmp/devenv-aaa
  [ "$status" -eq 3 ]
  [[ "$output" == *stack:reslot* ]]
}

@test "configured slot conflict names the owner" {
  stack_registry_claim 0 "$WTA" /tmp/devenv-aaa >/dev/null
  run stack_registry_claim 0 "$WTC" /tmp/devenv-ccc
  [ "$status" -eq 3 ]
  [[ "$output" == *"$WTA"* ]]
}

@test "gc reaps entries whose checkout is gone but keeps live ones" {
  stack_registry_claim 0 "$WTA" /tmp/devenv-aaa >/dev/null
  stack_registry_claim 5 /nonexistent-wt /tmp/devenv-ddd >/dev/null
  stack_registry_gc
  run stack_registry_list
  [[ "$output" == *'"slot": 0'* || "$output" == *'"slot":0'* ]]
  [[ "$output" != *'"slot": 5'* && "$output" != *'"slot":5'* ]]
}

@test "mark_down keeps a tombstone" {
  stack_registry_claim 0 "$WTA" /tmp/devenv-aaa >/dev/null
  stack_registry_mark_down 0
  run stack_registry_list
  [[ "$output" == *'"state": "down"'* || "$output" == *'"state":"down"'* ]]
}

@test "slot exhaustion exits 4" {
  reg="$(registry_dir)"
  mkdir -p "$reg"
  for s in $(seq 0 46); do
    registry_entry "$reg/stack-$s.json" "$s" /tmp
  done
  run stack_registry_claim auto "$WTA" /tmp/devenv-aaa
  [ "$status" -eq 4 ]
}

@test "_up does not stop sibling stacks" {
  run bash -c '! grep -q "down:others\|stack-down-others" <(sed -n "/^  _up:/,/^  [a-z]/p" Taskfile.yml)'
  [ "$status" -eq 0 ]
}

@test "local:status prints a STACKS table from the registry" {
  stack_registry_claim 0 "$WTA" /tmp/devenv-aaa >/dev/null
  run task local:status
  [ "$status" -eq 0 ]
  [[ "$output" == *STACKS* ]]
  [[ "$output" == *"$(basename "$WTA")"* ]]
}

@test "claim against a healthy stack conflicts and names the owner" {
  stack_registry_claim 0 "$WTA" /tmp/devenv-aaa >/dev/null
  stack_registry_refresh_pid 0 $$ '{}'
  run stack_registry_claim 0 "$WTC" /tmp/devenv-ccc
  [ "$status" -eq 3 ]
  [[ "$output" == *"$WTA"* ]]
}

@test "claim after a simulated reboot reaps the stale entry" {
  stack_registry_claim 0 "$WTA" /tmp/devenv-aaa >/dev/null
  sh -c 'exit 0' &
  dead=$!
  wait "$dead" || true
  stack_registry_refresh_pid 0 "$dead" '{}'
  run stack_registry_claim 0 "$WTC" /tmp/devenv-ccc
  [ "$status" -eq 0 ] && [ "$output" = 0 ]
}

@test "parallel claims: exactly one winner per slot, no torn entries" {
  for i in 1 2 3 4 5 6; do
    d=$(mktemp -d)
    bash -c '. devenv/lib/stack-registry.sh; stack_registry_claim auto "$1" "$2"' _ "$d" "/tmp/devenv-par-$i" >"$BATS_TEST_TMPDIR/out.$i" 2>"$BATS_TEST_TMPDIR/err.$i" &
  done
  wait
  values=$(for f in "$BATS_TEST_TMPDIR"/out.*; do cat "$f"; echo; done | sort -n | paste -sd, -)
  [ "$values" = "0,1,2,3,4,5" ]
  for f in "$XDG_STATE_HOME"/hydraos-local/stacks/stack-*.json; do
    python3 -m json.tool "$f" >/dev/null
  done
}

@test "deleting a worktree without down frees its slot via gc" {
  stack_registry_claim 0 "$WTA" /tmp/devenv-aaa >/dev/null
  rm -rf "$WTA"
  run stack_registry_claim 0 "$WTC" /tmp/devenv-ccc
  [ "$status" -eq 0 ] && [ "$output" = 0 ]
}

@test "gc asks a live socket before reaping a dead-pid entry" {
  export PROBE_SOCK="$BATS_TEST_TMPDIR/probe.sock"
  reg="$(registry_dir)"
  mkdir -p "$reg"
  registry_entry "$reg/stack-7.json" 7 "$WTA" /tmp/devenv-gc "$PROBE_SOCK" 999999
  unix_socket "$PROBE_SOCK"
  mock_bin process-compose '
[ -S "$PROBE_SOCK" ] && exit 0
exit 1'
  run stack_registry_gc
  [ "$status" -eq 0 ]
  [ -f "$reg/stack-7.json" ]
}

@test "gc reaps a dead-pid entry when the socket is silent" {
  sock="$BATS_TEST_TMPDIR/dead.sock"
  reg="$(registry_dir)"
  mkdir -p "$reg"
  registry_entry "$reg/stack-8.json" 8 "$WTA" /tmp/devenv-gc "$sock" 999999
  unix_socket "$sock"
  mock_bin process-compose 'exit 1'
  run stack_registry_gc
  [ "$status" -eq 0 ]
  [ ! -f "$reg/stack-8.json" ]
}

@test "stack-others report lists siblings with liveness and skips self" {
  sock="$BATS_TEST_TMPDIR/sib.sock"
  reg="$(registry_dir)"
  mkdir -p "$reg"
  registry_entry "$reg/stack-0.json" 0 "$DEVENV_ROOT" /tmp/devenv-self /tmp/self.sock
  registry_entry "$reg/stack-1.json" 1 "$reg/sib" /tmp/devenv-sib "$sock"
  unix_socket "$sock"
  mock_bin process-compose 'echo "[]"'
  run devenv/scripts/stack-others.sh report
  [ "$status" -eq 0 ]
  [[ "$output" == *"slot 1"* ]]
  [[ "$output" == *"live=1"* ]]
  [[ "$output" != *"slot 0"* ]]
}

@test "claim publishes the full entry key set the control center parses" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  run stack_registry_list
  [ "$status" -eq 0 ]
  for key in slot checkout devenvRuntime pcSock pcDaemonPid state claimedAt lastUpAt ports; do
    [[ "$output" == *"\"$key\":"* ]]
  done
}

@test "a pinned slot re-points a claim whose bring-up never completed" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  slot=$(stack_registry_claim 4 "$WTA" /tmp/devenv-aaa 1 2>/dev/null)
  [ "$slot" = 4 ]
  [ ! -e "$(registry_dir)/stack-0.json" ]
  [ -e "$(registry_dir)/stack-4.json" ]
}

@test "re-pointing an unused claim says which slot it released" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  run stack_registry_claim 4 "$WTA" /tmp/devenv-aaa 1
  [[ "$output" == *"releasing the unused slot-0 claim"* ]]
}

@test "a claim that already came up still refuses a different slot" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  run stack_registry_claim 4 "$WTA" /tmp/devenv-aaa 0
  [ "$status" -eq 3 ]
  [[ "$output" == *stack:reslot* ]]
  [ -e "$(registry_dir)/stack-0.json" ]
}

@test "a claim with a live supervisor refuses a different slot even when unapplied" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  stack_registry_refresh_pid 0 "$$" '{}' >/dev/null
  run stack_registry_claim 4 "$WTA" /tmp/devenv-aaa 1
  [ "$status" -eq 3 ]
  [[ "$output" == *stack:reslot* ]]
  [ -e "$(registry_dir)/stack-0.json" ]
}

@test "an unapplied re-point does not disturb another checkout's claim" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  stack_registry_claim auto "$WTB" /tmp/devenv-bbb >/dev/null
  run stack_registry_claim 4 "$WTA" /tmp/devenv-aaa 1
  [ "$status" -eq 0 ]
  [ -e "$(registry_dir)/stack-1.json" ]
  run stack_registry_claim auto "$WTB" /tmp/devenv-bbb
  [ "$output" = 1 ]
}

@test "an entry with an unreadable pid is never treated as unused" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  printf 'not json' >"$(registry_dir)/stack-0.json"
  run _stack_registry_entry_unused_nl "$(registry_dir)/stack-0.json"
  [ "$status" -ne 0 ]
}

@test "an auto claim keeps its own slot even when nothing was ever brought up" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  run stack_registry_claim auto "$WTA" /tmp/devenv-aaa 1
  [ "$status" -eq 0 ]
  [ "$output" = 0 ]
}

@test "stack-env prints this checkout's slot, ports and state root from the registry and the eval" {
  reg="$(registry_dir)"
  mkdir -p "$reg"
  registry_entry "$reg/stack-1.json" 1 "$DEVENV_ROOT"
  registry_entry "$reg/stack-2.json" 2 "$WTA"
  mock_bin devenv 'printf "%s\n" "{\"stack.slot\": 1, \"ports\": {\"lab\": 20502, \"labWeb\": 20505, \"hubApi\": {\"base\": 20600, \"step\": 2}, \"spoke\": {\"base\": 20520, \"step\": 1}}, \"env.LOCAL_STATE\": \"/home/a b/.local/share/local-s1\"}"'
  run devenv/scripts/stack-env.sh
  [ "$status" -eq 0 ]
  eval "$output"
  [ "$STACK_SLOT" = 1 ]
  [ "$LAB_PORT" = 20502 ]
  [ "$LAB_WEB_PORT" = 20505 ]
  [ "$HUB_API_PORT_BASE" = 20600 ]
  [ "$SPOKE_PORT_BASE" = 20520 ]
  [ "$LOCAL_STATE" = "/home/a b/.local/share/local-s1" ]
}

@test "stack-env refuses a checkout that holds no slot" {
  reg="$(registry_dir)"
  mkdir -p "$reg"
  registry_entry "$reg/stack-0.json" 0 "$WTA"
  mock_bin devenv 'printf "%s\n" "{\"stack.slot\": 0, \"ports\": {}, \"env.LOCAL_STATE\": \"/x\"}"'
  run devenv/scripts/stack-env.sh
  [ "$status" -ne 0 ]
  [[ "$output" == *"$DEVENV_ROOT"* ]]
  [[ "$output" == *"task up"* ]]
}

@test "stack-env refuses an eval whose slot differs from the registry claim" {
  reg="$(registry_dir)"
  mkdir -p "$reg"
  registry_entry "$reg/stack-1.json" 1 "$DEVENV_ROOT"
  mock_bin devenv 'printf "%s\n" "{\"stack.slot\": 3, \"ports\": {}, \"env.LOCAL_STATE\": \"/x\"}"'
  run devenv/scripts/stack-env.sh
  [ "$status" -ne 0 ]
  [[ "$output" == *stack:reslot* ]]
}

@test "stack-env gives its devenv eval a reason when the caller sets none" {
  reg="$(registry_dir)"
  mkdir -p "$reg"
  registry_entry "$reg/stack-1.json" 1 "$DEVENV_ROOT"
  mock_bin devenv '[ -n "${SECRETSPEC_REASON:-}" ] || { echo "secretspec: a reason is required" >&2; exit 1; }
printf "%s\n" "{\"stack.slot\": 1, \"ports\": {\"lab\": 20502, \"labWeb\": 20505, \"hubApi\": {\"base\": 20600}, \"spoke\": {\"base\": 20520}}, \"env.LOCAL_STATE\": \"/x\"}"'
  unset SECRETSPEC_REASON
  run devenv/scripts/stack-env.sh
  [ "$status" -eq 0 ]
  [[ "$output" == *"STACK_SLOT=1"* ]]
}

@test "stack-env passes a caller's SECRETSPEC_REASON through unchanged" {
  reg="$(registry_dir)"
  mkdir -p "$reg"
  registry_entry "$reg/stack-1.json" 1 "$DEVENV_ROOT"
  mock_bin devenv 'printf "%s" "$SECRETSPEC_REASON" >"$BATS_TEST_TMPDIR/reason"
printf "%s\n" "{\"stack.slot\": 1, \"ports\": {\"lab\": 20502, \"labWeb\": 20505, \"hubApi\": {\"base\": 20600}, \"spoke\": {\"base\": 20520}}, \"env.LOCAL_STATE\": \"/x\"}"'
  SECRETSPEC_REASON="caller: my own reason" run devenv/scripts/stack-env.sh
  [ "$status" -eq 0 ]
  [ "$(cat "$BATS_TEST_TMPDIR/reason")" = "caller: my own reason" ]
}

@test "stack-env names the eval step and the remedy when the eval fails" {
  reg="$(registry_dir)"
  mkdir -p "$reg"
  registry_entry "$reg/stack-1.json" 1 "$DEVENV_ROOT"
  mock_bin devenv 'exit 1'
  run devenv/scripts/stack-env.sh
  [ "$status" -ne 0 ]
  [[ "$output" == *"stack-env: devenv eval"* ]]
  [[ "$output" == *"SECRETSPEC_REASON"* ]]
}

stack_down_script() {
  python3 - "$PWD" >"$BATS_TEST_TMPDIR/stack-down" <<'PY'
import sys
src = open("devenv.nix").read()
block = src.split("scripts.stack-down = {", 1)[1]
body = block.split("exec = ''", 1)[1].split("\n    '';", 1)[0]
print(body.replace("${repoRoot}", sys.argv[1]).replace("''${", "${"))
PY
  mock_bin python 'exit 0'
  mock_bin devenv 'exit 0'
  mock_bin stack-reap 'exit 0'
}

@test "stack-down marks the registry entry of its own checkout down" {
  stack_registry_claim 0 "$DEVENV_ROOT" /tmp/devenv-self >/dev/null
  export DEVENV_STATE="$BATS_TEST_TMPDIR/devenv-state"
  mkdir -p "$DEVENV_STATE"
  printf '0\n' >"$DEVENV_STATE/stack-slot-applied"
  stack_down_script
  run bash "$BATS_TEST_TMPDIR/stack-down"
  [ "$status" -eq 0 ]
  run stack_registry_list
  [[ "$output" == *'"state": "down"'* ]]
}

@test "stack-down leaves an entry it does not own alone" {
  stack_registry_claim 0 "$WTA" /tmp/devenv-aaa >/dev/null
  export DEVENV_STATE="$BATS_TEST_TMPDIR/devenv-state"
  mkdir -p "$DEVENV_STATE"
  printf '0\n' >"$DEVENV_STATE/stack-slot-applied"
  stack_down_script
  run bash "$BATS_TEST_TMPDIR/stack-down"
  [ "$status" -eq 0 ]
  run stack_registry_list
  [[ "$output" == *'"state": "up"'* ]]
}

@test "stack_applied_slot from the registry lib refuses an empty stamp" {
  export DEVENV_STATE="$BATS_TEST_TMPDIR/devenv-state"
  mkdir -p "$DEVENV_STATE"
  : >"$DEVENV_STATE/stack-slot-applied"
  run bash -c '. devenv/lib/stack-registry.sh; stack_applied_slot stack-down 2>/dev/null'
  [ "$status" -eq 64 ]
  [ -z "$output" ]
}

@test "stack_applied_slot fails a set -e caller's command substitution on a non-numeric stamp" {
  export DEVENV_STATE="$BATS_TEST_TMPDIR/devenv-state"
  mkdir -p "$DEVENV_STATE"
  printf 'garbage' >"$DEVENV_STATE/stack-slot-applied"
  run bash -c 'set -euo pipefail; . devenv/lib/stack-registry.sh; slot=$(stack_applied_slot stack-release); echo "reached $slot"'
  [ "$status" -eq 64 ]
  [[ "$output" != *reached* ]]
}

@test "stack_applied_slot reads an unset DEVENV_STATE under set -u as no stamp" {
  run bash -c 'set -u; unset DEVENV_STATE; . devenv/lib/stack-registry.sh; stack_applied_slot stack-down'
  [ "$status" -eq 1 ]
  [[ "$output" == *"owns no slot"* ]]
}

@test "stack-claim records the claim under DEVENV_ROOT, not the tree the script sits in" {
  mkdir -p "$WTB/devenv/lib"
  cp devenv/lib/stack-registry.sh devenv/lib/with-hardlink-lock.sh devenv/lib/local-state.sh "$WTB/devenv/lib/"
  mock_bin devenv 'printf "%s\n" "{\"stack.slot\": 0}"'
  run env DEVENV_ROOT="$WTB" DEVENV_RUNTIME="$BATS_TEST_TMPDIR/rt" DEVENV_STATE="$BATS_TEST_TMPDIR/st" \
    bash devenv/scripts/stack-claim.sh
  [ "$status" -eq 0 ]
  run stack_registry_list
  [[ "$output" == *"\"checkout\": \"$WTB\""* ]]
  [[ "$output" != *"\"checkout\": \"$PWD\""* ]]
}

@test "a task verb refuses a shell whose devenv belongs to another tree" {
  run env DEVENV_ROOT="$WTA" task --dry up
  [ "$status" -ne 0 ]
  [[ "$output" == *"$WTA"* ]]
  [[ "$output" == *"direnv allow"* ]]
  run env -u DEVENV_ROOT task --dry up
  [ "$status" -ne 0 ]
  [[ "$output" == *"bootstrap.sh"* ]]
  run task --dry up
  [ "$status" -eq 0 ]
}

@test "restart begin and end round-trip under the checkout and leave its slot entry alone" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  stack_registry_restart_begin "$WTA" 4242
  run python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]]["pid"])' "$(registry_dir)/restarts.json" "$WTA"
  [ "$output" = 4242 ]
  run python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print("restart" in d, d["checkout"])' "$(registry_dir)/stack-0.json"
  [ "$output" = "False $WTA" ]
  stack_registry_restart_end "$WTA" 4242
  run python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2]))' "$(registry_dir)/restarts.json" "$WTA"
  [ "$output" = None ]
}

@test "restart end never resurrects an entry a reslot released" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  stack_registry_restart_begin "$WTA" 4242
  stack_registry_release 0
  stack_registry_restart_end "$WTA" 4242
  [ ! -e "$(registry_dir)/stack-0.json" ]
}

@test "restart end leaves a claim another runner took in place" {
  stack_registry_restart_begin "$WTA" 4242
  stack_registry_restart_begin "$WTA" 4343
  stack_registry_restart_end "$WTA" 4242
  run python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]]["pid"])' "$(registry_dir)/restarts.json" "$WTA"
  [ "$output" = 4343 ]
}

@test "restart begin refuses a pid that is not a number" {
  run stack_registry_restart_begin "$WTA" '1}'
  [ "$status" -eq 64 ]
}

@test "restart begin refuses an empty checkout" {
  run stack_registry_restart_begin '' 4242
  [ "$status" -eq 64 ]
}

@test "await-restart returns at once when the recorded runner is dead" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  sh -c 'exit 0' &
  dead=$!
  wait "$dead" || true
  stack_registry_restart_begin "$WTA" "$dead"
  run timeout 5 bash devenv/lib/stack-registry.sh await-restart "$WTA" 30
  [ "$status" -eq 0 ]
  [[ "$output" != *"in flight"* ]]
}

@test "await-restart lets the runner's own bring-up through" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  stack_registry_restart_begin "$WTA" "$$"
  run env STACK_RESTART_RUNNER_PID=$$ timeout 5 bash devenv/lib/stack-registry.sh await-restart "$WTA" 30
  [ "$status" -eq 0 ]
  [[ "$output" != *"in flight"* ]]
}

@test "await-restart waits for a live runner and proceeds once it exits" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  sleep 3 &
  runner=$!
  stack_registry_restart_begin "$WTA" "$runner"
  start=$SECONDS
  run timeout 20 bash devenv/lib/stack-registry.sh await-restart "$WTA" 30
  [ "$status" -eq 0 ]
  [[ "$output" == *"in flight for $WTA (runner pid $runner)"* ]]
  [ $((SECONDS - start)) -ge 2 ]
}

@test "await-restart waits for a reslot chain that moved the checkout to a new slot" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  sleep 3 &
  runner=$!
  stack_registry_restart_begin "$WTA" "$runner"
  stack_registry_release 0
  stack_registry_claim 4 "$WTA" /tmp/devenv-aaa >/dev/null
  start=$SECONDS
  run timeout 20 bash devenv/lib/stack-registry.sh await-restart "$WTA" 30
  [ "$status" -eq 0 ]
  [[ "$output" == *"in flight for $WTA"* ]]
  [ $((SECONDS - start)) -ge 2 ]
}

@test "await-restart waits for a reslot chain while the checkout holds no slot between the two" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  sleep 3 &
  runner=$!
  stack_registry_restart_begin "$WTA" "$runner"
  stack_registry_release 0
  start=$SECONDS
  run timeout 20 bash devenv/lib/stack-registry.sh await-restart "$WTA" 30
  [ "$status" -eq 0 ]
  [[ "$output" == *"in flight for $WTA"* ]]
  [ $((SECONDS - start)) -ge 2 ]
}

@test "await-restart ignores another checkout's restart" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  stack_registry_claim auto "$WTB" /tmp/devenv-bbb >/dev/null
  stack_registry_restart_begin "$WTB" "$$"
  run timeout 5 bash devenv/lib/stack-registry.sh await-restart "$WTA" 30
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}

@test "await-restart gives up after its bound and says it is proceeding" {
  stack_registry_claim auto "$WTA" /tmp/devenv-aaa >/dev/null
  sleep 30 &
  runner=$!
  stack_registry_restart_begin "$WTA" "$runner"
  run timeout 20 bash devenv/lib/stack-registry.sh await-restart "$WTA" 1
  kill "$runner" 2>/dev/null || true
  [ "$status" -eq 0 ]
  [[ "$output" == *"bringing up anyway"* ]]
}

@test "await-restart is a no-op for a checkout that holds no slot" {
  run timeout 5 bash devenv/lib/stack-registry.sh await-restart "$WTB" 30
  [ "$status" -eq 0 ]
  [ -z "$output" ]
}
