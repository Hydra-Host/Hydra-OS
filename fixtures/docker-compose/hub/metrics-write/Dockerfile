# nginx:alpine ships neither openssl nor htpasswd; entrypoint.sh hashes the write password with openssl.
FROM nginx:1.27-alpine
RUN apk add --no-cache openssl=~3.3
