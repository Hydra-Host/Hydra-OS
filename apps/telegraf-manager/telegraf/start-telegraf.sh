#!/bin/sh
set -eu

: "${TELEGRAF_CONFIG_DIR:?TELEGRAF_CONFIG_DIR must name the directory that holds base.conf and owned.conf}"
: "${TELEGRAF_BASE_CONF_PATH:?TELEGRAF_BASE_CONF_PATH must name the base.conf that telegraf-manager writes}"

waited=0
until [ -s "$TELEGRAF_BASE_CONF_PATH" ]; do
  if [ $((waited % 30)) -eq 0 ]; then
    echo "start-telegraf: waiting for $TELEGRAF_BASE_CONF_PATH" >&2
  fi
  sleep 1
  waited=$((waited + 1))
done

exec /entrypoint.sh telegraf --config-directory "$TELEGRAF_CONFIG_DIR" --watch-config notify "$@"
