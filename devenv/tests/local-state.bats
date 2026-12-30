bats_require_minimum_version 1.5.0

# Proves the one-time move of the pre-rebrand brokkr-local folders onto hydraos-local, under a private
# XDG_STATE_HOME and XDG_DATA_HOME.

setup() {
  cd "$BATS_TEST_DIRNAME/../.."
  . devenv/lib/bats-helpers.bash
  isolated_state
  OLD="$XDG_STATE_HOME/brokkr-local"
  NEW="$XDG_STATE_HOME/hydraos-local"
}

migrate() {
  bash -c '. devenv/lib/local-state.sh; migrate_local_state'
}

@test "only the old folder: it moves, and the old name points at the new one" {
  mkdir -p "$OLD/stacks" "$XDG_DATA_HOME/brokkr-local/scenarios"
  echo '{"slot":3}' >"$OLD/stacks/stack-3.json"
  echo saved >"$XDG_DATA_HOME/brokkr-local/scenarios/smoke.yaml"
  run --separate-stderr migrate
  [ "$status" -eq 0 ] && [ -z "$stderr" ]
  [ "$(cat "$NEW/stacks/stack-3.json")" = '{"slot":3}' ]
  [ "$(readlink "$OLD")" = hydraos-local ]
  [ "$(cat "$XDG_DATA_HOME/hydraos-local/scenarios/smoke.yaml")" = saved ]
  [ "$(readlink "$XDG_DATA_HOME/brokkr-local")" = hydraos-local ]
}

@test "only the new folder: nothing changes" {
  mkdir -p "$NEW/stacks"
  run --separate-stderr migrate
  [ "$status" -eq 0 ] && [ -z "$stderr" ]
  [ ! -e "$OLD" ] && [ -d "$NEW/stacks" ]
}

@test "neither folder: nothing is created" {
  run --separate-stderr migrate
  [ "$status" -eq 0 ] && [ -z "$stderr" ]
  [ -z "$(ls -A "$XDG_STATE_HOME")" ] && [ -z "$(ls -A "$XDG_DATA_HOME")" ]
}

@test "both folders: the new one is kept, the old one is untouched, and one warning names both" {
  mkdir -p "$OLD/stacks" "$NEW/stacks"
  echo old >"$OLD/stacks/stack-1.json"
  run --separate-stderr migrate
  [ "$status" -eq 0 ]
  [ "$(printf '%s\n' "$stderr" | grep -c "both $OLD and $NEW exist")" -eq 1 ]
  [ "$(cat "$OLD/stacks/stack-1.json")" = old ]
  [ ! -L "$OLD" ] && [ ! -e "$NEW/stacks/stack-1.json" ]
}

@test "a second run after the move is silent" {
  mkdir -p "$OLD"
  migrate
  run --separate-stderr migrate
  [ "$status" -eq 0 ] && [ -z "$stderr" ]
}

@test "two runs at the same moment move the folder once and lose nothing" {
  mkdir -p "$OLD/stacks"
  for slot in 0 1 2; do echo "{\"slot\":$slot}" >"$OLD/stacks/stack-$slot.json"; done
  migrate 2>"$BATS_TEST_TMPDIR/a.err" &
  migrate 2>"$BATS_TEST_TMPDIR/b.err" &
  wait
  [ "$(ls "$NEW/stacks" | wc -l | tr -d ' ')" -eq 3 ]
  [ "$(readlink "$OLD")" = hydraos-local ]
  [ ! -s "$BATS_TEST_TMPDIR/a.err" ] && [ ! -s "$BATS_TEST_TMPDIR/b.err" ]
  [ -z "$(find "$XDG_STATE_HOME" -maxdepth 1 -name '.hydraos-local.lock*')" ]
}

@test "runs from subshells of one shell all finish" {
  mkdir -p "$OLD/stacks"
  run timeout 20 bash -c '. devenv/lib/local-state.sh
    (migrate_local_state) & (migrate_local_state) & (migrate_local_state) &
    wait'
  [ "$status" -eq 0 ]
  [ -d "$NEW/stacks" ] && [ "$(readlink "$OLD")" = hydraos-local ]
}

@test "a run waits while a live holder has the lock" {
  mkdir -p "$OLD"
  sleep 30 &
  holder=$!
  echo "$holder" >"$XDG_STATE_HOME/.hydraos-local.lock"
  migrate &
  waiter=$!
  sleep 2
  [ -d "$OLD" ] && [ ! -L "$OLD" ] && [ ! -e "$NEW" ]
  rm -f "$XDG_STATE_HOME/.hydraos-local.lock"
  kill "$holder"
  wait "$waiter"
  [ "$(readlink "$OLD")" = hydraos-local ]
}

@test "a lock left by a dead holder is taken over" {
  mkdir -p "$OLD"
  echo 4000000 >"$XDG_STATE_HOME/.hydraos-local.lock"
  run migrate
  [ "$status" -eq 0 ]
  [ -d "$NEW" ] && [ "$(readlink "$OLD")" = hydraos-local ]
}

@test "a third checkout on a pre-rebrand registry sees both claims and takes the next slot" {
  WTA=$(mktemp -d) WTB=$(mktemp -d) WTC=$(mktemp -d)
  bash -c '. devenv/lib/stack-registry.sh
    stack_registry_claim auto "$1" /tmp/devenv-aaa && stack_registry_claim auto "$2" /tmp/devenv-bbb' _ "$WTA" "$WTB"
  mv "$NEW" "$OLD"
  run bash -c '. devenv/lib/stack-registry.sh; stack_registry_claim auto "$1" /tmp/devenv-ccc' _ "$WTC"
  rm -rf "$WTA" "$WTB" "$WTC"
  [ "$status" -eq 0 ] && [ "$output" = 2 ]
  [ "$(readlink "$OLD")" = hydraos-local ]
}
