#!/bin/sh
set -eu

RUN_UID=999
RUN_GID="$TELEGRAF_CONF_GID"

own_conf() {
  dir="$(dirname "$1")"
  mkdir -p "$dir" && chown "$RUN_UID:$RUN_GID" "$dir" || return 1
  [ ! -f "$1" ] || chown "$RUN_UID:$RUN_GID" "$1"
}

if [ "$(id -u)" != 0 ]; then
  exec node dist/main
fi

if own_conf "$TELEGRAF_OWNED_CONF_PATH" &&
  own_conf "$TELEGRAF_BASE_CONF_PATH" &&
  su-exec "$RUN_UID:$RUN_GID" true; then
  exec su-exec "$RUN_UID:$RUN_GID" node dist/main
fi

echo "telegraf-manager: cannot switch to user $RUN_UID, continuing as root" >&2
exec node dist/main
