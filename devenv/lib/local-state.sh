#!/usr/bin/env bash
# The host-wide local-stack folders: state (slot registry, sudoers and bootstrap markers, installer
# logs) and data (the scenario library). They were named brokkr-local before the rebrand, and this
# file is the only code that moves them: the TypeScript and Python readers fall back to the old
# folder instead.

. "$(dirname "${BASH_SOURCE[0]}")/with-hardlink-lock.sh"

local_state_dir() { printf '%s/hydraos-local' "${XDG_STATE_HOME:-$HOME/.local/state}"; }
local_data_dir() { printf '%s/hydraos-local' "${XDG_DATA_HOME:-$HOME/.local/share}"; }

# The old name stays as a symlink: a checkout still on the old code, or an installer run that opened
# its log there, keeps writing into the same folder rather than recreating a second registry.
_move_legacy_local_dir() { # <parent>
  local old="$1/brokkr-local" new="$1/hydraos-local" lock="$1/.hydraos-local.lock" mine
  [ -d "$old" ] && [ ! -L "$old" ] || return 0
  if [ -e "$new" ]; then
    echo "⚠ both $old and $new exist: using $new. Remove $old once nothing in it is needed." >&2
    return 0
  fi
  # acquire_hardlink_lock needs $BASHPID, which macOS /bin/bash 3.2 (bootstrap.sh before Nix) lacks,
  # and owns the EXIT trap. $RANDOM keeps the link source private: subshells of one shell share $$,
  # and the first to finish would delete the other's.
  mine="$lock.$$.$RANDOM"
  printf '%s\n' "$$" >"$mine"
  hardlink_lock_spin "$lock" "$mine"
  if [ -d "$old" ] && [ ! -L "$old" ] && [ ! -e "$new" ]; then
    mv "$old" "$new" && ln -s hydraos-local "$old" || echo "⚠ could not move $old to $new" >&2
  fi
  rm -f "$lock" "$mine"
}

migrate_local_state() {
  _move_legacy_local_dir "${XDG_STATE_HOME:-$HOME/.local/state}"
  _move_legacy_local_dir "${XDG_DATA_HOME:-$HOME/.local/share}"
}
