bats_require_minimum_version 1.5.0

setup() {
  cd "$BATS_TEST_DIRNAME/../.."
  . devenv/lib/bats-helpers.bash
  export STORE="$BATS_TEST_TMPDIR/result"
  export CALLS="$BATS_TEST_TMPDIR/calls"
  : >"$CALLS"
}

# compute: counts its calls and prints $ANSWER
ask() { # [bash -c prelude]
  run bash -c '. devenv/lib/with-shared-result.sh
compute() { printf x >>"$CALLS"; printf "%s" "${ANSWER-fresh}"; return "${RC:-0}"; }
'"${1:-}"'
shared_result "$STORE" compute'
}

calls() { wc -c <"$CALLS" | tr -d ' '; }

@test "with no store the command runs and its result is stored" {
  ask
  [ "$status" -eq 0 ]
  [ "$output" = fresh ]
  [ "$(calls)" -eq 1 ]
  read -r at stored <"$STORE"
  [ "$stored" = fresh ]
  [ "$at" -gt 0 ]
}

@test "a result whose computation started after the question is reused" {
  # a far-future start time stands in for a computation that began while this caller waited
  printf '%s %s\n' 99999999999999999 waited >"$STORE"
  ask
  [ "$status" -eq 0 ]
  [ "$output" = waited ]
  [ "$(calls)" -eq 0 ]
}

@test "a result older than the question is computed again" {
  printf '%s %s\n' 1 stale >"$STORE"
  ask
  [ "$status" -eq 0 ]
  [ "$output" = fresh ]
  [ "$(calls)" -eq 1 ]
  read -r _ stored <"$STORE"
  [ "$stored" = fresh ]
}

@test "a malformed store is computed again" {
  printf 'not-a-time stale\n' >"$STORE"
  ask
  [ "$status" -eq 0 ]
  [ "$output" = fresh ]
  [ "$(calls)" -eq 1 ]
}

@test "a store with a time and no result is computed again" {
  printf '99999999999999999\n' >"$STORE"
  ask
  [ "$status" -eq 0 ]
  [ "$output" = fresh ]
  [ "$(calls)" -eq 1 ]
}

@test "a failing command returns 1 and leaves the store as it was" {
  printf '%s %s\n' 1 stale >"$STORE"
  RC=3 ask
  [ "$status" -eq 1 ]
  [ "$(cat "$STORE")" = "1 stale" ]
}

@test "an empty result returns 1 and stores nothing" {
  ANSWER= ask
  [ "$status" -eq 1 ]
  [ ! -e "$STORE" ]
}

@test "a shell with no EPOCHREALTIME computes every time" {
  printf '%s %s\n' 99999999999999999 waited >"$STORE"
  ask 'unset EPOCHREALTIME'
  [ "$status" -eq 0 ]
  [ "$output" = fresh ]
  [ "$(calls)" -eq 1 ]
}

@test "the lock is released when the call ends" {
  ask
  [ "$status" -eq 0 ]
  [ ! -e "$STORE.lock" ]
  [ -z "$(find "$BATS_TEST_TMPDIR" -name 'result.lock.*')" ]
}

@test "callers that ask together run the command at most two times" {
  for n in 1 2 3 4 5 6; do
    bash -c '. devenv/lib/with-shared-result.sh
compute() { printf x >>"$CALLS"; sleep 1; printf fresh; }
shared_result "$STORE" compute' >"$BATS_TEST_TMPDIR/out.$n" &
  done
  wait
  for n in 1 2 3 4 5 6; do [ "$(cat "$BATS_TEST_TMPDIR/out.$n")" = fresh ]; done
  [ "$(calls)" -ge 1 ]
  [ "$(calls)" -le 2 ]
}
