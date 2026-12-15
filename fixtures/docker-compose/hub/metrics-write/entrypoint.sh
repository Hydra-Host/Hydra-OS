#!/bin/sh
set -eu

if [ -z "${METRICS_WRITE_USER:-}" ] || [ -z "${METRICS_WRITE_PASSWORD:-}" ]; then
  echo "METRICS_WRITE_USER and METRICS_WRITE_PASSWORD are required" >&2
  exit 1
fi

# SHA-512 crypt, which nginx verifies through musl's crypt(3); stock auth_basic cannot check bcrypt.
# openssl comes from the Dockerfile; the password goes in on stdin, not argv.
hash=$(printf '%s' "$METRICS_WRITE_PASSWORD" | openssl passwd -6 -stdin)
printf '%s:%s\n' "$METRICS_WRITE_USER" "$hash" >/etc/nginx/htpasswd

exec nginx -g 'daemon off;'
