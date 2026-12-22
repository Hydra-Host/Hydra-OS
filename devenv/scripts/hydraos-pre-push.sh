#!/usr/bin/env bash
# body of the pre-push hook (devenv/modules/dx.nix runs the store copy of this file).
set -euo pipefail

# Render output live on the terminal instead of letting prek buffer it (prek surfaces a
# hook's captured output only on failure). Pairs with turbo's stream renderer below. No
# /dev/tty (CI / non-interactive push) → leave stdio as-is. HYDRAOS_PRE_PUSH_TTY names
# another file to probe and write to, for the tests.
tty_dev="${HYDRAOS_PRE_PUSH_TTY:-/dev/tty}"
if [ -z "${BROKKR_PRE_PUSH_NO_TTY:-}" ] && { : >"$tty_dev"; } 2>/dev/null; then
  exec >"$tty_dev" 2>&1 <"$tty_dev"
fi

positive_int() {
  case "$1" in '' | *[!0-9]* | 0) return 1 ;; esac
}

# own: test the packages that own a changed file. dependents: also test their consumers, as CI does.
tests_scope="${HYDRAOS_PRE_PUSH_TESTS:-own}"
case "$tests_scope" in own | dependents) ;; *)
  echo "pre-push: HYDRAOS_PRE_PUSH_TESTS must be own or dependents, got '$tests_scope'" >&2
  exit 1
  ;;
esac
slots="${HYDRAOS_PRE_PUSH_SLOTS:-1}"
case "$slots" in '' | *[!0-9]*)
  echo "pre-push: HYDRAOS_PRE_PUSH_SLOTS must be an integer (0 turns the queue off), got '$slots'" >&2
  exit 1
  ;;
esac
# vitest reads this with parseInt, so "50%" would mean 50 workers
if [ -n "${VITEST_MAX_WORKERS+set}" ] && ! positive_int "$VITEST_MAX_WORKERS"; then
  echo "pre-push: VITEST_MAX_WORKERS must be a positive integer, got '$VITEST_MAX_WORKERS'" >&2
  exit 1
fi

cores=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || true)
positive_int "$cores" || cores=4
# each slot gets an equal share of the cores
[ "$slots" -gt 1 ] && cores=$((cores / slots))
[ "$cores" -lt 1 ] && cores=1

# turbo runs 10 tasks at once by default, which overloads the host. Size the tasks from the
# cores, then cap them at half the memory with about 4 GB each. A value in the environment wins.
pre_push_tasks() {
  local mem_gb tasks by_mem
  tasks=$((cores / 4))
  [ "$tasks" -lt 2 ] && tasks=2
  [ "$tasks" -gt 8 ] && tasks=8
  mem_gb=$(sysctl -n hw.memsize 2>/dev/null | awk '{ printf "%d", $1 / 1073741824 + 0.5 }' || true)
  if [ -z "$mem_gb" ]; then
    mem_gb=$(awk '/^MemTotal:/ { printf "%d", $2 / 1048576 + 0.5 }' /proc/meminfo 2>/dev/null || true)
  fi
  case "$mem_gb" in '' | *[!0-9]*) ;; *)
    by_mem=$((mem_gb / 8))
    [ "$by_mem" -lt 1 ] && by_mem=1
    [ "$tasks" -gt "$by_mem" ] && tasks=$by_mem
    ;;
  esac
  export TURBO_CONCURRENCY="${TURBO_CONCURRENCY:-$tasks}"
}

# vitest gives each task a worker per core. Share the cores between the test tasks that run at
# once. One task gets more than half of them only when no type check runs beside the tests.
pre_push_workers() { # [<test tasks selected>] [<non-empty: the tests run alone>]
  local limit="$TURBO_CONCURRENCY" at_once workers twice
  positive_int "$limit" || limit=2
  at_once=$limit
  if positive_int "${1:-}" && [ "$1" -lt "$at_once" ]; then at_once=$1; fi
  if [ -z "${2:-}" ] && [ "$at_once" -lt 2 ]; then at_once=2; fi
  workers=$((cores / at_once))
  # suites that all start at once are mostly small and end early, and the large one then runs with
  # idle cores. Let them use twice the cores for that time, with at most half of the cores each.
  if positive_int "${1:-}" && [ "$1" -le "$limit" ] && [ "$at_once" -ge 2 ]; then
    twice=$((2 * cores / at_once))
    workers=$((cores / 2))
    [ "$workers" -gt "$twice" ] && workers=$twice
  fi
  [ "$workers" -lt 2 ] && workers=2
  [ "$workers" -gt 16 ] && workers=16
  export VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-$workers}"
  echo "pre-push: $TURBO_CONCURRENCY tasks at once, $VITEST_MAX_WORKERS test workers each (override: TURBO_CONCURRENCY, VITEST_MAX_WORKERS)"
}

slot_wait_note() { # <seconds waited>
  [ $(($1 % 30)) -eq 0 ] || return 0
  local who
  who=$(cat "$slot_dir"/slot-*.who 2>/dev/null | tr '\n' ' ' || true)
  echo "pre-push: waited ${1}s for another push to finish its checks${who:+ (in $who)}, and runs beside it after ${slot_wait_s}s. HYDRAOS_PRE_PUSH_SLOTS=0 skips the queue."
}

# One push at a time for each host: every push sizes itself for the whole machine. The state
# directory does not change with the checkout or the shell, as one under TMPDIR or PWD would.
pre_push_slot() {
  [ "$slots" -gt 0 ] || return 0
  local lib="${HYDRAOS_HARDLINK_LOCK_LIB:-$(dirname "${BASH_SOURCE[0]}")/../lib/with-hardlink-lock.sh}"
  slot_wait_s="${HYDRAOS_PRE_PUSH_WAIT:-}"
  # a push with no terminal waits in silence, and an agent shell stops a command after 600 s
  positive_int "$slot_wait_s" || slot_wait_s=120
  slot_dir="${XDG_STATE_HOME:-${HOME:-/tmp}/.local/state}/hydraos/pre-push"
  if [ ! -r "$lib" ] || ! mkdir -p "$slot_dir" 2>/dev/null; then
    echo "pre-push: no queue on this host ($lib or $slot_dir is not usable)" >&2
    return 0
  fi
  # shellcheck source=devenv/lib/with-hardlink-lock.sh
  . "$lib"
  # a holder that hangs gives up its slot after 30 minutes, so it cannot make every push wait
  if ! acquire_hardlink_slot "$slot_dir" "$slots" "$slot_wait_s" slot_wait_note 30; then
    echo "pre-push: no free slot after ${slot_wait_s}s, so this push runs beside the other one" >&2
  fi
}

pre_push_tasks

echo "Ensuring workspace dependencies are installed..."
if command -v hydraos-pnpm-install >/dev/null 2>&1; then
  hydraos-pnpm-install --frozen-lockfile
else
  pnpm install --frozen-lockfile
fi

run_checks() { # <test suites selected, or empty> <non-empty: the tests run alone> <command...>
  pre_push_workers "$1" "$2"
  shift 2
  pre_push_slot
  "$@"
}

# turbo's interactive TUI (turbo.json `ui: "tui"`) panics under prek — its crossterm input
# reader has no controlling terminal as a wrapped git hook ("reader source not set"). Force
# the stream renderer for the pre-push run.
if ! base=$(git merge-base origin/master HEAD 2>/dev/null); then
  echo "pre-push: no merge-base with origin/master; checking the full graph"
  run_checks "" "" pnpm turbo run typecheck test --ui stream
  exit 0
fi
export TURBO_SCM_BASE="$base"

own_tests=""
[ "$tests_scope" = own ] && own_tests=--own-tests
# a checkout that predates the plan script fails here and keeps its own selection
plan=$(pnpm run --silent affected:plan --committed --with-typecheck ${own_tests:+"$own_tests"} 2>/dev/null) || plan=""
typechecks=${plan#typecheck=}
typechecks=${typechecks%% *}
tests=${plan##* test=}
[ "$plan" = "typecheck=$typechecks test=$tests" ] || plan=""
case "$typechecks$tests" in '' | *[!0-9]*) plan="" ;; esac

if [ -z "$plan" ]; then
  echo "pre-push: checking packages changed since $base"
  # no count: size as for one suite, which is what this selection got before the plan existed
  run_checks 1 "" pnpm test:affected --committed --with-typecheck --ui stream
  exit 0
fi
if [ "$typechecks" -eq 0 ] && [ "$tests" -eq 0 ]; then
  echo "pre-push: nothing to type-check or test since $base"
  exit 0
fi

echo "pre-push: $typechecks type checks and $tests test suites for the changes since $base"
if [ -n "$own_tests" ]; then
  echo "pre-push: tests cover the changed packages only, CI tests their consumers (HYDRAOS_PRE_PUSH_TESTS=dependents runs them here)"
  if [ "$tests" -eq 0 ]; then
    echo "pre-push: no changed package has a test suite, so this push runs no test"
  fi
fi
alone=""
[ "$typechecks" -eq 0 ] && alone=1
run_checks "$tests" "$alone" pnpm test:affected --committed --with-typecheck ${own_tests:+"$own_tests"} --ui stream
