setup() {
  cd "$BATS_TEST_DIRNAME/../.."
  . devenv/lib/bats-helpers.bash
  isolated_state
  export DEVENV_ROOT="$BATS_TEST_TMPDIR/root"
  export DEVENV_STATE="$BATS_TEST_TMPDIR/devenv-state"
  export PC_SOCKET_PATH="$BATS_TEST_TMPDIR/pc.sock"
  export CALLS="$BATS_TEST_TMPDIR/pc-calls"
  mkdir -p "$DEVENV_ROOT/.devenv" "$DEVENV_STATE"
  echo 4242 >"$DEVENV_ROOT/.devenv/processes.pid"
  unix_socket "$PC_SOCKET_PATH"
  mock_bin devenv 'case "$2" in
stack.slot) echo "{\"stack.slot\": 7}" ;;
ports) echo "{\"ports\": {\"hub\": 23000}}" ;;
esac'
  mock_bin process-compose 'echo x >>"$CALLS"; [ "$(wc -l <"$CALLS")" -ge "${PC_ANSWERS_AFTER:-1}" ]'
  . devenv/lib/stack-registry.sh
}

@test "records the supervisor pid and stamps the rendered slot" {
  stack_registry_claim 7 "$DEVENV_ROOT" /tmp/devenv-rec >/dev/null
  run bash devenv/scripts/stack-record-up.sh
  [ "$status" -eq 0 ]
  [ "$(cat "$DEVENV_STATE/stack-slot-applied")" = 7 ]
  run stack_registry_list
  [[ "$output" == *'"pcDaemonPid": 4242'* ]]
  [[ "$output" == *'"hub": 23000'* ]]
}

@test "waits until process-compose answers before recording" {
  stack_registry_claim 7 "$DEVENV_ROOT" /tmp/devenv-rec >/dev/null
  PC_ANSWERS_AFTER=3 run bash devenv/scripts/stack-record-up.sh
  [ "$status" -eq 0 ]
  [ "$(wc -l <"$CALLS" | tr -d ' ')" = 3 ]
  [ -f "$DEVENV_STATE/stack-slot-applied" ]
}

@test "a checkout with no registry entry still succeeds and writes no stamp" {
  run bash devenv/scripts/stack-record-up.sh
  [ "$status" -eq 0 ]
  [[ "$output" == *"no registry entry"* ]]
  [ ! -e "$DEVENV_STATE/stack-slot-applied" ]
}
