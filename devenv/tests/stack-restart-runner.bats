
setup() {
  cd "$BATS_TEST_DIRNAME/../.."
  . devenv/lib/bats-helpers.bash
  isolated_state
  STATE=$BATS_TEST_TMPDIR/devenv-state
  mkdir -p "$STATE"
  export ORDER=$BATS_TEST_TMPDIR/order
  : >"$ORDER"
  MARKER=$STATE/lab-restart.json
  JOB=$BATS_TEST_TMPDIR/lab-restart.job
  printf '{"opId":"reinit","runId":"r1","reason":"reinit","startedAt":1,"logPath":"%s"}' "$STATE/lab-restart.log" >"$MARKER"
  mock_bin phase-now 'python3 -c "import json,sys; print(json.load(open(sys.argv[1])).get(\"phase\"))" "$LAB_RESTART_MARKER"'
  for step in stack-down stack-await-down stack-wipe-data stack-reset stack-purge stack-reslot stack-up stack-reconcile; do
    mock_step "$step" 0
  done
  mock_bin sleep 'exit 0'
  mock_bin process-compose 'printf "[]\n"'
  export DEVENV_RUNTIME=$BATS_TEST_TMPDIR/runtime
  export PC_SOCKET_PATH=$DEVENV_RUNTIME/pc.sock
  mock_bin launchctl 'printf "%s\n" "launchctl $*" >>"$ORDER"'
}

mock_step() {
  mock_bin "$1" "printf '%s %s\\n' $1 \"\$(phase-now)\" >>\"\$ORDER\"
exit $2"
}

write_job() {
  {
    printf "export LAB_RESTART_MARKER='%s'\n" "$MARKER"
    printf "export LAB_RESTART_RUN_ID='%s'\n" r1
    printf "export LAB_RESTART_LOG='%s'\n" "$STATE/lab-restart.log"
    printf "export LAB_RESTART_WIPE='%s'\n" "$1"
    printf "export LAB_RESTART_CWD='%s'\n" "$PWD"
    printf "export DEVENV_ROOT='%s'\n" "$PWD"
  } >"$JOB"
}

marker_get() {
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2]))' "$MARKER" "$1"
}

registry_restart() {
  python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get(sys.argv[2]))' "$XDG_STATE_HOME/hydraos-local/stacks/restarts.json" "$PWD"
}

@test "a plain recreate walks down, up and reconcile in order and records a clean exit" {
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 0 ]
  [ "$(cat "$ORDER")" = "$(printf 'stack-down down\nstack-up up\nstack-reconcile reconcile')" ]
  [ "$(marker_get phase)" = reconcile ]
  [ "$(marker_get exitCode)" = 0 ]
  [ "$(marker_get launcher)" = fork ]
  [ "$(marker_get runnerPid)" -gt 1 ]
  [ "$(marker_get opId)" = reinit ]
}

@test "the job file is consumed on read" {
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 0 ]
  [ ! -e "$JOB" ]
}

@test "a data wipe runs only after the down gate, between down and up" {
  write_job stack-wipe-data
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" systemd-run
  [ "$status" -eq 0 ]
  [ "$(cat "$ORDER")" = "$(printf 'stack-down down\nstack-await-down down\nstack-wipe-data wipe\nstack-up up\nstack-reconcile reconcile')" ]
  [ "$(marker_get exitCode)" = 0 ]
}

@test "a refused down gate skips the wipe, still brings the stack up, and reports the gate" {
  mock_step stack-await-down 1
  write_job stack-wipe-data
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 1 ]
  [[ "$(cat "$ORDER")" != *stack-wipe-data* ]]
  [[ "$(cat "$ORDER")" == *"stack-up up"* ]]
  [ "$(marker_get exitCode)" = 1 ]
  [ "$(marker_get phase)" = down ]
}

@test "a failed wipe outranks a clean bring-up" {
  mock_step stack-wipe-data 2
  write_job stack-wipe-data
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 2 ]
  [[ "$(cat "$ORDER")" == *"stack-reconcile reconcile"* ]]
  [ "$(marker_get exitCode)" = 2 ]
  [ "$(marker_get phase)" = wipe ]
}

@test "reset carries its own down, so the chain is one wipe phase then up" {
  write_job stack-reset
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 0 ]
  [ "$(cat "$ORDER")" = "$(printf 'stack-reset wipe\nstack-up up\nstack-reconcile reconcile')" ]
}

@test "a failed bring-up skips the reconcile and names the up phase" {
  mock_step stack-up 3
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 3 ]
  [[ "$(cat "$ORDER")" != *stack-reconcile* ]]
  [ "$(marker_get exitCode)" = 3 ]
  [ "$(marker_get phase)" = up ]
}

# stack-up that refuses on a held datastore port for its first <n> calls, then succeeds
mock_port_refusal() { # <n>
  mock_bin stack-up "n=\$(( \$(cat \"\$BATS_TEST_TMPDIR/up-calls\" 2>/dev/null || echo 0) + 1 ))
echo \$n >\"\$BATS_TEST_TMPDIR/up-calls\"
printf 'stack-up %s\\n' \"\$(phase-now)\" >>\"\$ORDER\"
if [ \$n -le $1 ]; then
  echo 'error: Error from custom function: Port 5432 is already in use. Use --strict-ports=false to auto-allocate an available port.' >&2
  exit 1
fi"
}

@test "a bring-up refused on a still-held datastore port is retried once and the recreate finishes" {
  mock_port_refusal 1
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 0 ]
  [ "$(cat "$ORDER")" = "$(printf 'stack-down down\nstack-up up\nstack-up up\nstack-reconcile reconcile')" ]
  [ "$(marker_get phase)" = reconcile ]
  [ "$(marker_get exitCode)" = 0 ]
  grep -q 'retrying the bring-up once' "$STATE/lab-restart.log"
  grep -q 'Port 5432 is already in use' "$STATE/lab-restart.log"
}

@test "a port refusal that outlasts the retry is the up phase's failure, after two tries" {
  mock_port_refusal 5
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 1 ]
  [ "$(grep -c '^stack-up' "$ORDER")" -eq 2 ]
  [ "$(marker_get phase)" = up ]
  [ "$(marker_get exitCode)" = 1 ]
}

@test "any other bring-up failure is not retried" {
  mock_step stack-up 3
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$(grep -c '^stack-up' "$ORDER")" -eq 1 ]
  ! grep -q 'retrying the bring-up' "$STATE/lab-restart.log"
}

@test "the not-ready code from the reconcile phase is a finished recreate, not a failed up phase" {
  mock_step stack-reconcile 1
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 0 ]
  [ "$(marker_get phase)" = reconcile ]
  [ "$(marker_get exitCode)" = 0 ]
  grep -q '⚠ not ready' "$STATE/lab-restart.log"
}

@test "the bring-up defers its reconcile to the runner and knows the runner as its own" {
  mock_bin stack-up 'printf "%s %s\n" "${STACK_UP_NO_RECONCILE:-}" "${STACK_RESTART_RUNNER_PID:-}" >>"$ORDER"'
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 0 ]
  [ "$(sed -n 2p "$ORDER")" = "1 $(marker_get runnerPid)" ]
}

@test "the runner holds the checkout's restart claim while it runs and releases it after" {
  slot=$(bash devenv/lib/stack-registry.sh claim auto "$PWD" /tmp/devenv-runner)
  mock_bin stack-up 'python3 -c "import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]][\"pid\"])" "$XDG_STATE_HOME/hydraos-local/stacks/restarts.json" "$PWD" >>"$ORDER"'
  write_job '' "$slot"
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 0 ]
  [ "$(sed -n 2p "$ORDER")" = "$(marker_get runnerPid)" ]
  [ "$(registry_restart)" = None ]
}

@test "a concurrent bring-up waits on a reslot chain once it holds the new slot, until the runner ends" {
  export WAITER=$BATS_TEST_TMPDIR/waiter
  slot=$(bash devenv/lib/stack-registry.sh claim auto "$PWD" /tmp/devenv-old)
  mock_bin stack-reslot "bash devenv/lib/stack-registry.sh release $slot && bash devenv/lib/stack-registry.sh claim 4 \"\$PWD\" /tmp/devenv-new >/dev/null"
  mock_bin stack-up 'env -u STACK_RESTART_RUNNER_PID bash devenv/lib/stack-registry.sh await-restart "$PWD" 30 >"$WAITER" 2>&1 3>&- &
echo $! >"$WAITER.pid"
for _ in $(seq 1 100); do
  grep -q "in flight" "$WAITER" && break
  python3 -c "import time; time.sleep(0.05)"
done'
  write_job stack-reslot "$slot"
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 0 ]
  [ -e "$XDG_STATE_HOME/hydraos-local/stacks/stack-4.json" ]
  [[ "$(cat "$WAITER")" == *"in flight"* ]]
  await 10 eval '! kill -0 "$(cat "$WAITER.pid")" 2>/dev/null'
}

@test "the runner deregisters its launchd job when the chain ends" {
  write_job '' 0
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" launchctl hydraos-stack-restart-0
  [ "$status" -eq 0 ]
  [ "$(tail -n 1 "$ORDER")" = "launchctl remove hydraos-stack-restart-0" ]
}

@test "a respawn finds the job consumed, runs nothing and deregisters itself" {
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" launchctl hydraos-stack-restart-0
  [ "$status" -eq 0 ]
  [ "$(cat "$ORDER")" = "launchctl remove hydraos-stack-restart-0" ]
}

@test "an unknown launcher is refused before anything runs" {
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" cron
  [ "$status" -eq 64 ]
  [ -e "$JOB" ]
  [ ! -s "$ORDER" ]
}

@test "an unknown wipe is refused and recorded" {
  write_job stack-format-disk
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 64 ]
  [ ! -s "$ORDER" ]
  [ "$(marker_get exitCode)" = 64 ]
}

@test "a runner leaves a marker another restart wrote untouched" {
  printf '{"opId":"reinit","runId":"r2","reason":"reinit","startedAt":2,"logPath":"%s"}' "$STATE/lab-restart.log" >"$MARKER"
  write_job ''
  run bash devenv/scripts/stack-restart-runner.sh "$JOB" fork
  [ "$status" -eq 0 ]
  [ "$(marker_get runId)" = r2 ]
  [ "$(marker_get runnerPid)" = None ]
  [ "$(marker_get phase)" = None ]
  [ "$(marker_get exitCode)" = None ]
}
