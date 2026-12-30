# syntax=docker/dockerfile:1

ARG VERSION=0.0.0-dev

# Shared node/pnpm toolchain. VERSION is deliberately NOT read here: an early ARG/ENV re-keys
# every downstream layer on each bump, defeating the registry build cache.
FROM node:24.22-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS node-base
# Refuses a base image whose bundled brotli decoder is older than 1.2.1.
RUN node -e 'const f=process.versions.brotli.split(".").map(Number),m=[1,2,1],i=m.findIndex((y,k)=>f[k]!==y);if(i>=0&&!(f[i]>m[i])){console.error("bundled brotli "+process.versions.brotli+" is older than 1.2.1");process.exit(1)}'
RUN corepack enable && corepack install -g pnpm@11.21.0
# pnpm 11 defaults verifyDepsBeforeRun to `install`, so `pnpm exec`/`pnpm run` fire an implicit
# install mid-build that reaches the registry. The install layer below is the authority.
ENV pnpm_config_verify_deps_before_run=false
ENV npm_config_nodedir=/usr/local
# node-gyp toolchain: the frozen workspace install builds native deps of sibling packages.
RUN apk add --no-cache python3=~3.14 py3-setuptools=~82.0 make=~4.4 g++=~15.2 linux-headers=~7.0
WORKDIR /src

# Manifest-only staging so the install layer re-keys only on lockfile/package.json changes.
FROM node-base AS manifests
# Pinned and installed above the context copy so a repo change never re-resolves it; apps/api/Dockerfile
# gives the reason the pin is hard.
RUN npm install -g --ignore-scripts turbo@2.9.14
COPY . /all
RUN mkdir /out && cd /all && \
    cp --parents pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs package.json /out/ && \
    find apps packages -maxdepth 3 -name package.json -not -path '*/node_modules/*' \
      -exec cp --parents {} /out/ \;
# Only out/full is consumed: the install stays on the root lockfile, which resolves every workspace.
RUN cd /all && turbo prune telegraf-manager --docker

FROM node-base AS pnpm-base
COPY --from=manifests /out/ ./
RUN pnpm --frozen-lockfile install
# BuildKit keys a stage COPY by the copied content, so a change outside these workspaces leaves this
# layer and the install above it intact.
COPY --from=manifests /all/out/full/apps ./apps
COPY --from=manifests /all/out/full/packages ./packages
COPY --from=manifests /all/turbo.json ./

FROM pnpm-base AS build
# turbo (not bare pnpm --filter) so @repo/* workspace deps build first.
# The remote cache guard, noCheck and the digests: see apps/api/Dockerfile.
ARG TURBO_API
ARG TURBO_TEAM
RUN --mount=type=secret,id=turbo_token --mount=type=secret,id=turbo_sig --mount=type=secret,id=ci_ca_bundle \
    --mount=type=bind,source=scripts/docker/turbo-build.sh,target=/usr/local/lib/image-build/turbo-build.sh \
    sh /usr/local/lib/image-build/turbo-build.sh -- build --filter=telegraf-manager && \
    test -f apps/telegraf-manager/dist/main.js
# `pnpm deploy --prod` writes the self-contained runtime tree; dist/ is grafted next to it.
RUN pnpm --config.trustLockfile=true --filter telegraf-manager deploy --prod /deploy && \
    cp -R apps/telegraf-manager/dist /deploy/dist && \
    cp -R apps/telegraf-manager/assets /deploy/assets

FROM node:24.22-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS ipmitool-build
RUN --mount=type=bind,source=apps/zctrl/native/ipmitool,target=/usr/local/lib/image-build/ipmitool \
    sh /usr/local/lib/image-build/ipmitool/build.sh

# The manager loads a zone addendum with `telegraf config check` before appending it to owned.conf.
# Keep the tag on the FROM of apps/telegraf-manager/telegraf/Dockerfile, so both parse a config alike.
FROM telegraf:1.40.4-alpine@sha256:cf86d98a43dc341ef551f0ed9e7d0e77363ef8be1de2fb6de4fb4103fb415da1 AS telegraf

FROM node:24.22-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS release
# Refuses a base image whose bundled brotli decoder is older than 1.2.1.
RUN node -e 'const f=process.versions.brotli.split(".").map(Number),m=[1,2,1],i=m.findIndex((y,k)=>f[k]!==y);if(i>=0&&!(f[i]>m[i])){console.error("bundled brotli "+process.versions.brotli+" is older than 1.2.1");process.exit(1)}'
ENV NODE_ENV=production
RUN apk upgrade --no-cache && apk add --no-cache coreutils=~9 ipmitool=~1.8 su-exec=~0 tini=~0.19
COPY --from=ipmitool-build /out/ipmitool /usr/sbin/ipmitool
COPY --from=ipmitool-build /out/COPYING /usr/share/licenses/ipmitool/COPYING
RUN timeout --preserve-status 5s ipmitool -V

# VERSION consumed late (read at runtime via process.env), so a bump re-keys only these layers.
ARG VERSION
ENV TELEGRAF_MANAGER_VERSION=${VERSION}
ENV TELEGRAF_OWNED_CONF_PATH=/local/telegraf.d/owned.conf \
    TELEGRAF_BASE_CONF_PATH=/local/telegraf.d/base.conf \
    TELEGRAF_CONF_GID=999
WORKDIR /app

COPY --from=build /deploy/node_modules ./node_modules
COPY --from=build /deploy/dist         ./dist
# The renderer reads assets/telegraf/owned-devices.conf.njk relative to cwd (/app).
COPY --from=build /deploy/assets       ./assets
COPY --from=telegraf /usr/bin/telegraf /usr/local/bin/telegraf
COPY --chmod=755 apps/telegraf-manager/docker-entrypoint.sh ./docker-entrypoint.sh
COPY LICENSE NOTICE THIRD-PARTY-LICENSES.md ./

# tini forwards SIGTERM to Node so main.ts's shutdown handler runs.
ENTRYPOINT ["/sbin/tini", "--", "/app/docker-entrypoint.sh"]
