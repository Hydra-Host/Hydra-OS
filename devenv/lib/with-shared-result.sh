#!/usr/bin/env bash
# one computation for the callers that ask at the same moment, serialized on a hardlink lock. A caller
# that waited takes the stored result only when its computation started at or after the caller's
# question, so nobody reads an answer older than its question. Anything else computes again.
# usage: . with-shared-result.sh; out="$(shared_result <store-path> <command> [args...])"
. "${BASH_SOURCE[0]%/*}/with-hardlink-lock.sh"

shared_result() {
  local store="$1" asked at cached out
  shift
  asked="${EPOCHREALTIME/[.,]/}"
  acquire_hardlink_lock "$store.lock"
  if [ -r "$store" ] && read -r at cached <"$store" && [ -n "$cached" ] &&
    [ "${at:-0}" -ge "${asked:-x}" ] 2>/dev/null; then
    printf '%s' "$cached"
    return 0
  fi
  at="${EPOCHREALTIME/[.,]/}"
  out="$("$@")" || return 1
  [ -n "$out" ] || return 1
  printf '%s %s\n' "$at" "$out" >"$store.$BASHPID.tmp" && mv -f "$store.$BASHPID.tmp" "$store"
  printf '%s' "$out"
}
