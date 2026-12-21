bats_require_minimum_version 1.5.0

setup() {
  cd "$BATS_TEST_DIRNAME/../.."
  . devenv/lib/bats-helpers.bash
  export LOCK="$BATS_TEST_TMPDIR/stack.lock"
  export WITNESS="$BATS_TEST_TMPDIR/witness"
}

sidecars() {
  find "$BATS_TEST_TMPDIR" -name 'stack.lock.*'
}

@test "acquisition hardlinks the pid record onto the lock path" {
  run bash -c '. devenv/lib/with-hardlink-lock.sh
acquire_hardlink_lock "$LOCK"
mine=$BASHPID
printf "%s %s %s %s\n" "$(cat "$LOCK")" "$mine" \
  "$(ls -i "$LOCK" | awk "{print \$1}")" "$(ls -i "$LOCK.$mine" | awk "{print \$1}")"'
  [ "$status" -eq 0 ]
  read -r content pid lock_inode record_inode <<<"$output"
  [ "$content" = "$pid" ]
  [ "$lock_inode" = "$record_inode" ]
}

@test "the exit trap releases the lock and its pid record" {
  run bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_lock "$LOCK"'
  [ "$status" -eq 0 ]
  [ ! -e "$LOCK" ]
  [ -z "$(sidecars)" ]
}

@test "a live holder blocks a second acquirer" {
  bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_lock "$LOCK"; printf held >"$WITNESS"; sleep 30' \
    >/dev/null 2>&1 &
  holder=$!
  await 10 test -s "$WITNESS"
  run timeout 2 bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_lock "$LOCK"; printf stole'
  kill "$holder" 2>/dev/null
  wait "$holder" 2>/dev/null || true
  [ "$status" -eq 124 ]
  [ "$output" != stole ]
}

@test "a dead holder's lock is stolen" {
  bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_lock "$LOCK"; trap - EXIT'
  [ -e "$LOCK" ]
  run timeout 10 bash -c '. devenv/lib/with-hardlink-lock.sh
acquire_hardlink_lock "$LOCK"
[ "$(cat "$LOCK")" = "$BASHPID" ] && printf stole'
  [ "$status" -eq 0 ]
  [ "$output" = stole ]
}

@test "release spares a lock another holder has taken over" {
  run bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_lock "$LOCK"; printf "999999\n" >"$LOCK"'
  [ "$status" -eq 0 ]
  [ -e "$LOCK" ]
  [ "$(cat "$LOCK")" = 999999 ]
  [ -z "$(sidecars)" ]
}

@test "the lock record names the subshell pid, not the top-level shell" {
  run bash -c '. devenv/lib/with-hardlink-lock.sh
( acquire_hardlink_lock "$LOCK"; printf "%s %s %s\n" "$$" "$BASHPID" "$(cat "$LOCK")" )'
  [ "$status" -eq 0 ]
  read -r toplevel subshell content <<<"$output"
  [ "$toplevel" != "$subshell" ]
  [ "$content" = "$subshell" ]
}

@test "a claim from a dead subshell does not block the next claim in the same shell" {
  run --separate-stderr timeout 10 bash -c '. devenv/lib/with-hardlink-lock.sh
( acquire_hardlink_lock "$LOCK"; kill -9 $BASHPID )
acquire_hardlink_lock "$LOCK"
printf second'
  [ "$status" -eq 0 ]
  [ "$output" = second ]
}

@test "the extra cleanup argument runs with the lock release" {
  run bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_lock "$LOCK" "printf extra >\"$WITNESS\""'
  [ "$status" -eq 0 ]
  [ ! -e "$LOCK" ]
  [ -z "$(sidecars)" ]
  [ "$(cat "$WITNESS")" = extra ]
}

@test "a slot claim takes the first free slot and records the directory of its holder" {
  run bash -c '. devenv/lib/with-hardlink-lock.sh
acquire_hardlink_slot "$LOCK.d" 2 0
printf "%s %s %s %s\n" "$lock" "$(cat "$lock")" "$BASHPID" "$(cat "$lock.who")"'
  [ "$status" -eq 0 ]
  read -r path content pid who <<<"$output"
  [ "$path" = "$LOCK.d/slot-1" ]
  [ "$content" = "$pid" ]
  [ "$who" = "$PWD" ]
  [ -z "$(ls "$LOCK.d")" ]
}

@test "a second claim takes the second slot and a third one times out" {
  bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_slot "$LOCK.d" 2 0; printf held >"$WITNESS"; sleep 30' \
    >/dev/null 2>&1 &
  holder=$!
  await 10 test -s "$WITNESS"
  run bash -c '. devenv/lib/with-hardlink-lock.sh
acquire_hardlink_slot "$LOCK.d" 2 0 && printf "%s " "$lock"
( acquire_hardlink_slot "$LOCK.d" 2 2 ) || printf full'
  kill "$holder" 2>/dev/null
  wait "$holder" 2>/dev/null || true
  [ "$status" -eq 0 ]
  [ "$output" = "$LOCK.d/slot-2 full" ]
}

@test "a slot claim that times out leaves the holder's slot and calls the wait hook" {
  bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_slot "$LOCK.d" 1 0; printf held >"$WITNESS"; sleep 30' \
    >/dev/null 2>&1 &
  holder=$!
  await 10 test -s "$WITNESS"
  held=$(cat "$LOCK.d/slot-1")
  run bash -c '. devenv/lib/with-hardlink-lock.sh
note() { printf "waited=%s " "$1"; }
acquire_hardlink_slot "$LOCK.d" 1 2 note || printf "timeout lock=[%s]" "$lock"'
  after=$(cat "$LOCK.d/slot-1")
  kill "$holder" 2>/dev/null
  wait "$holder" 2>/dev/null || true
  [ "$status" -eq 0 ]
  [ "$output" = "waited=0 timeout lock=[]" ]
  [ "$after" = "$held" ]
}

@test "a slot claim steals the slot of a dead holder" {
  mkdir -p "$LOCK.d"
  printf '999999\n' >"$LOCK.d/slot-1"
  printf '/gone\n' >"$LOCK.d/slot-1.who"
  run timeout 10 bash -c '. devenv/lib/with-hardlink-lock.sh
acquire_hardlink_slot "$LOCK.d" 1 0
[ "$(cat "$lock")" = "$BASHPID" ] && printf "stole %s" "$(cat "$lock.who")"'
  [ "$status" -eq 0 ]
  [ "$output" = "stole $PWD" ]
}

@test "a slot claim takes a slot that a live holder has held past the stale bound" {
  bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_slot "$LOCK.d" 1 0; printf held >"$WITNESS"; sleep 30' \
    >/dev/null 2>&1 &
  holder=$!
  await 10 test -s "$WITNESS"
  run bash -c '. devenv/lib/with-hardlink-lock.sh
( acquire_hardlink_slot "$LOCK.d" 1 0 "" 30 ) || printf "fresh "
touch -t 202001010000 "$LOCK.d/slot-1"
acquire_hardlink_slot "$LOCK.d" 1 0 "" 30
[ "$(cat "$lock")" = "$BASHPID" ] && [ -z "$(find "$lock" -mmin +30)" ] && printf stole'
  kill "$holder" 2>/dev/null
  wait "$holder" 2>/dev/null || true
  [ "$status" -eq 0 ]
  [ "$output" = "fresh stole" ]
  [ -z "$(ls "$LOCK.d")" ]
}

@test "the age of a slot counts from the claim, not from the start of the wait" {
  bash -c '. devenv/lib/with-hardlink-lock.sh; acquire_hardlink_slot "$LOCK.d" 1 0; printf held >"$WITNESS"; sleep 3' \
    >/dev/null 2>&1 &
  await 10 test -s "$WITNESS"
  run timeout 20 bash -c '. devenv/lib/with-hardlink-lock.sh
age_claim() { touch -t 202001010000 "$lockmine"; }
acquire_hardlink_slot "$LOCK.d" 1 10 age_claim
[ -z "$(find "$lock" -mmin +30)" ] && printf fresh'
  [ "$status" -eq 0 ]
  [ "$output" = fresh ]
}
