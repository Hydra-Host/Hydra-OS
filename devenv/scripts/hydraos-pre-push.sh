#!/usr/bin/env bash
# body of the pre-push hook (devenv/modules/dx.nix runs the store copy of this file).
set -euo pipefail

# Render output live on the terminal instead of letting prek buffer it (prek surfaces a
# hook's captured output only on failure). Pairs with turbo's stream renderer below. No
# /dev/tty (CI / non-interactive push) → leave stdio as-is.
if [ -z "${BROKKR_PRE_PUSH_NO_TTY:-}" ] && { : >/dev/tty; } 2>/dev/null; then
  exec >/dev/tty 2>&1 </dev/tty
fi

# turbo runs 10 tasks at once by default and vitest gives each one a worker per core, which
# overloads the host. Size both from the cores, then cap the tasks at half the memory with
# about 4 GB each. A value already in the environment wins.
pre_push_limits() {
  local cores mem_gb workers tasks by_mem
  cores=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || true)
  case "$cores" in '' | *[!0-9]* | 0) cores=4 ;; esac
  workers=$((cores / 2))
  [ "$workers" -lt 2 ] && workers=2
  [ "$workers" -gt 16 ] && workers=16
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
  export VITEST_MAX_WORKERS="${VITEST_MAX_WORKERS:-$workers}"
  # vitest reads this with parseInt, so "50%" would mean 50 workers
  case "$VITEST_MAX_WORKERS" in '' | *[!0-9]* | 0)
    echo "pre-push: VITEST_MAX_WORKERS must be a positive integer, got '$VITEST_MAX_WORKERS'" >&2
    exit 1
    ;;
  esac
  echo "pre-push: $TURBO_CONCURRENCY tasks at once, $VITEST_MAX_WORKERS test workers each (override: TURBO_CONCURRENCY, VITEST_MAX_WORKERS)"
}
pre_push_limits

echo "Ensuring workspace dependencies are installed..."
if command -v hydraos-pnpm-install >/dev/null 2>&1; then
  hydraos-pnpm-install --frozen-lockfile
else
  pnpm install --frozen-lockfile
fi

# turbo's interactive TUI (turbo.json `ui: "tui"`) panics under prek — its crossterm input
# reader has no controlling terminal as a wrapped git hook ("reader source not set"). Force
# the stream renderer for the pre-push run.
if base=$(git merge-base origin/master HEAD 2>/dev/null); then
  echo "pre-push: checking packages changed since $base"
  TURBO_SCM_BASE="$base" pnpm test:affected --committed --with-typecheck --ui stream
else
  echo "pre-push: no merge-base with origin/master; checking the full graph"
  pnpm turbo run typecheck test --ui stream
fi
