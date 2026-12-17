#!/bin/sh
# The deploy tree of the hub and the admin image, in two halves: see item 5 of "Image build stages"
# in docs/architecture/ci.md.
# usage: deploy-tree.sh assemble <name> <package>, the checks of the tree, then deploy-tree.sh split <name>
# assemble completes /<name>-deps, the third-party tree of the deps stage, with the built workspace
# packages and the root of the deploy; split moves all but the third-party part to /out/<name>-deploy.
set -eu

root=${DEPLOY_TREE_ROOT:-}
usage="usage: deploy-tree.sh assemble <name> <package> | deploy-tree.sh split <name>"
[ $# -ge 2 ] || {
  echo "$usage" >&2
  exit 2
}
deps=$root/$2-deps
deploy=$root/$2-deploy

case $1 in
assemble)
  [ $# -eq 3 ] || {
    echo "$usage" >&2
    exit 2
  }
  # The deploy lockfile names a workspace package by its path from the deploy directory, so the
  # root of the deploy goes to a directory of the depth of the deps tree.
  pnpm --config.trustLockfile=true --filter="$3" deploy --prod --lockfile-only "$deploy" &
  pnpm --dir "$deps" install --frozen-lockfile --prod --offline --config.node-linker=hoisted --config.trustLockfile=true
  wait "$!"
  cmp "$deploy/package.json" "$deps/package.json"
  cmp "$deploy/pnpm-lock.yaml" "$deps/pnpm-lock.yaml"
  cp -a "$deploy/." "$deps/"
  ;;
split)
  mkdir "$deploy/node_modules"
  mv "$deps/node_modules/@repo" "$deps/node_modules/@hydrahost" "$deploy/node_modules/"
  cp -a "$deps/node_modules/.bin" "$deploy/node_modules/.bin"
  mkdir -p "$root/out"
  mv "$deploy" "$root/out/$2-deploy"
  ;;
*)
  echo "$usage" >&2
  exit 2
  ;;
esac
