#!/usr/bin/env bash
# exclusive cross-process lock via ln-hardlink (portable — no flock on darwin): steals the lock
# from a dead holder (kill -0 probe) and releases it via an EXIT trap; an optional extra cleanup
# command ($2) is appended to that trap.
#
# acquire_hardlink_lock installs (and overwrites) the shell's EXIT trap, so put any extra cleanup
# in $2 — do NOT set your own `trap ... EXIT` afterwards, it would drop the lock release. at most
# one lock per shell: a second call overwrites the first's trap (and the global $lock/$lockmine,
# which the trap references by name at EXIT-time, so they can't be function-local like $holder/$release).
# usage: . with-hardlink-lock.sh; acquire_hardlink_lock <lock-path> [extra-exit-cleanup]
acquire_hardlink_lock() {
  # $$ is the TOP-LEVEL shell's pid even inside (…) subshells — two sequential claims from
  # one long-lived shell (e.g. the claim + a later mutator in one script) collide on it and
  # the holder never dies. $BASHPID is per-(sub)shell, so the record dies with the holder.
  lock="$1"
  lockmine="$lock.$BASHPID"
  printf '%s\n' "$BASHPID" >"$lockmine"
  local release='rm -f "$lockmine"; [ "$(cat "$lock" 2>/dev/null || true)" = "$BASHPID" ] && rm -f "$lock" 2>/dev/null'
  # SC2064: expanding now is deliberate — $release is single-quote-authored, so its
  # variables (and any in $2) still expand when the trap fires (its value is baked into the trap
  # string here, so $release itself is not referenced at EXIT and is safe to keep function-local).
  # shellcheck disable=SC2064
  trap "$release${2:+; $2}" EXIT
  hardlink_lock_spin "$lock" "$lockmine"
}

# Waits until <mine> is hard-linked as <lock>, stealing the lock from a dead holder. It sets no trap
# and reads no $BASHPID, so a macOS /bin/bash 3.2 caller can use it with its own holder id and release.
hardlink_lock_spin() { # <lock> <mine>
  local holder
  while ! ln "$2" "$1" 2>/dev/null; do
    holder=$(cat "$1" 2>/dev/null || true)
    if [ -n "$holder" ] && kill -0 "$holder" 2>/dev/null; then
      sleep 1
    else
      rm -f "$1" 2>/dev/null || true
    fi
  done
}

# counting variant: the first free <dir>/slot-N, with $PWD in its .who file; returns 1 after the
# timeout. a slot is also taken from a live holder that has held it for more than stale-minutes.
# usage: acquire_hardlink_slot <dir> <slots> <timeout-seconds> [on-wait <seconds waited>] [stale-minutes]
acquire_hardlink_slot() {
  local dir="$1" slots="$2" timeout="$3" on_wait="${4:-}" stale="${5:-}" waited=0 n holder
  mkdir -p "$dir"
  lock=""
  lockmine="$dir/claim.$BASHPID"
  printf '%s\n' "$BASHPID" >"$lockmine"
  trap 'rm -f "$lockmine"; [ -n "$lock" ] && [ "$(cat "$lock" 2>/dev/null || true)" = "$BASHPID" ] && rm -f "$lock" "$lock.who" 2>/dev/null' EXIT
  while :; do
    n=1
    while [ "$n" -le "$slots" ]; do
      holder=$(cat "$dir/slot-$n" 2>/dev/null || true)
      if [ -n "$holder" ] && ! kill -0 "$holder" 2>/dev/null; then
        rm -f "$dir/slot-$n" "$dir/slot-$n.who" 2>/dev/null || true
      elif [ -n "$stale" ] && [ -n "$(find "$dir/slot-$n" -mmin "+$stale" 2>/dev/null)" ]; then
        rm -f "$dir/slot-$n" "$dir/slot-$n.who" 2>/dev/null || true
      fi
      if ln "$lockmine" "$dir/slot-$n" 2>/dev/null; then
        lock="$dir/slot-$n"
        # the age of a slot counts from the claim, not from the start of the wait
        touch "$lock"
        printf '%s\n' "$PWD" >"$lock.who"
        return 0
      fi
      n=$((n + 1))
    done
    [ "$waited" -ge "$timeout" ] && return 1
    [ -z "$on_wait" ] || "$on_wait" "$waited"
    sleep 2
    waited=$((waited + 2))
  done
}
