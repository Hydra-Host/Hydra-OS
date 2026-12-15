# nginx:alpine ships neither openssl nor htpasswd; entrypoint.sh hashes the write password with openssl.
FROM nginx:1.27-alpine
# DL3018: openssl floats with the pinned base's branch, like the nginx it ships with.
# hadolint ignore=DL3018
RUN apk add --no-cache openssl
