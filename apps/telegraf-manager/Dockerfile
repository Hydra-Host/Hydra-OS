# syntax=docker/dockerfile:1

ARG VERSION=0.0.0-dev

# Shared node/pnpm toolchain. VERSION is deliberately NOT read here: an early ARG/ENV re-keys
# every downstream layer on each bump, defeating the registry build cache.
FROM node:24-slim@sha256:03eae3ef7e88a9de535496fb488d67e02b9d96a063a8967bae657744ecd513f2 AS node-base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME/bin:$PNPM_HOME:$PATH"
RUN corepack enable && corepack install -g pnpm@11.21.0
# pnpm 11 defaults verifyDepsBeforeRun to `install`, so `pnpm exec`/`pnpm run` fire an implicit
# install mid-build that reaches the registry. The install layer below is the authority.
ENV pnpm_config_verify_deps_before_run=false
ENV npm_config_nodedir=/usr/local
# node-gyp toolchain: the frozen workspace install builds native deps of sibling packages.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends python3 python3-setuptools make g++
WORKDIR /src

# Manifest-only staging so the install layer re-keys only on lockfile/package.json changes.
FROM node-base AS manifests
# Pinned and installed above the context copy so a repo change never re-resolves it; apps/api/Dockerfile
# gives the reason the pin is hard.
RUN pnpm add -g turbo@2.7.5
COPY . /all
RUN mkdir /out && cd /all && \
    cp --parents pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs package.json /out/ && \
    find apps packages -maxdepth 3 -name package.json -not -path '*/node_modules/*' \
      -exec cp --parents {} /out/ \;
# Only out/full is consumed: the install stays on the root lockfile, which resolves every workspace.
RUN cd /all && turbo prune telegraf-manager --docker

FROM node-base AS pnpm-base
COPY --from=manifests /out/ ./
RUN pnpm install --frozen-lockfile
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

# The manager loads a zone addendum with `telegraf config check` before appending it to owned.conf.
# Keep the tag on the FROM of apps/telegraf-manager/telegraf/Dockerfile, so both parse a config alike.
FROM telegraf:1.40.3@sha256:2958e3cbdc22d702ebd4a1e2db004c564f52a866551a65817eea26011407ea66 AS telegraf

FROM node:24-slim@sha256:03eae3ef7e88a9de535496fb488d67e02b9d96a063a8967bae657744ecd513f2 AS release
ENV NODE_ENV=production
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt,sharing=locked \
    apt-get update && apt-get install -y --no-install-recommends curl ipmitool tini && rm -rf /var/lib/apt/lists/*

# VERSION consumed late (read at runtime via process.env), so a bump re-keys only these layers.
ARG VERSION
ENV TELEGRAF_MANAGER_VERSION=${VERSION}
WORKDIR /app

COPY --from=build /deploy/node_modules ./node_modules
COPY --from=build /deploy/dist         ./dist
# The renderer reads assets/telegraf/owned-devices.conf.njk relative to cwd (/app).
COPY --from=build /deploy/assets       ./assets
COPY --from=telegraf /usr/bin/telegraf /usr/local/bin/telegraf
COPY LICENSE NOTICE THIRD-PARTY-LICENSES.md ./

# tini forwards SIGTERM to Node so main.ts's shutdown handler runs.
ENTRYPOINT ["/usr/bin/tini", "--", "node", "dist/main"]
