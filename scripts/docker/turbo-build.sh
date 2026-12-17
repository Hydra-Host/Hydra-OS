#!/bin/sh
# The turbo build of an app image: `turbo run "$@"` behind the remote cache guard.
# usage: turbo-build.sh [--digest operator-root|proto|plugin-docs]... -- <turbo run arguments>
# With the cache credentials (a CI build) tsc6 emits without its type check, and an image build has no
# git, so --digest passes a $TURBO_ROOT$ input to turbo as a variable: see "Image build stages" in
# docs/architecture/ci.md.
set -eu

secrets=${IMAGE_BUILD_SECRETS:-/run/secrets}
base=packages/typescript-config/base.json

# exports $1 as the digest of the files that `find "$@"` lists
digest() {
  name=$1
  shift
  list=$(mktemp)
  find "$@" -exec sha256sum {} + >"$list"
  LC_ALL=C sort -o "$list" "$list"
  sum=$(sha256sum <"$list")
  rm -f "$list"
  export "$name=${sum%% *}"
}

while [ $# -gt 0 ]; do
  case $1 in
  --digest)
    case ${2:-} in
    operator-root) digest OPERATOR_ROOT_DIGEST plugins \( -name node_modules -o -name .hydraos \) -prune -o -type f ;;
    proto) digest PROTO_INPUTS_DIGEST proto buf.yaml buf.gen.yaml -type f ;;
    plugin-docs) digest PLUGIN_DOCS_DIGEST packages/plugins -name node_modules -prune -o -type f -name '*.mdx' ;;
    *)
      echo "turbo-build.sh: unknown digest: ${2:-}" >&2
      exit 2
      ;;
    esac
    shift 2
    ;;
  --)
    shift
    break
    ;;
  *)
    echo "usage: turbo-build.sh [--digest operator-root|proto|plugin-docs]... -- <turbo run arguments>" >&2
    exit 2
    ;;
  esac
done

if [ -n "${TURBO_API:-}" ] && [ -s "$secrets/turbo_token" ]; then
  TURBO_TOKEN=$(cat "$secrets/turbo_token")
  TURBO_REMOTE_CACHE_SIGNATURE_KEY=$(cat "$secrets/turbo_sig")
  SSL_CERT_FILE=$secrets/ci_ca_bundle
  NODE_EXTRA_CA_CERTS=$secrets/ci_ca_bundle
  export TURBO_TOKEN TURBO_REMOTE_CACHE_SIGNATURE_KEY SSL_CERT_FILE NODE_EXTRA_CA_CERTS
  trap 'sed -i "s/ \"noCheck\": true,//" "$base"' EXIT
  sed -i 's/"isolatedModules": true,/"isolatedModules": true, "noCheck": true,/' "$base"
  grep -q '"noCheck": true' "$base"
fi
pnpm exec turbo run "$@"
