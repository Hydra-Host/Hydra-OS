# syntax=docker/dockerfile:1

# Standalone documentation site (@repo/docs). Builds the Vite SPA and bundles the
# API reference (Redoc, generated offline from apps/api) into the same static output,
# then serves it all with a small Node static server (sirv). No nginx, no Caddy.
# TLS and routing belong at the edge, not in this image.
# Build context is the repo root (the build needs the pnpm workspace):
#   docker build -f apps/docs/Dockerfile -t brokkr-docs .

FROM node:24-slim AS base
ENV PNPM_HOME="/pnpm"
# pnpm 11 installs global bins into $PNPM_HOME/bin and refuses `add -g` unless that exact
# directory is on PATH; pnpm 8 used $PNPM_HOME itself. Both are listed so either resolves.
ENV PATH="$PNPM_HOME/bin:$PNPM_HOME:$PATH"
# Pin must match the workspace packageManager (package.json).
RUN corepack enable && corepack install -g pnpm@11.21.0
# pnpm 11 defaults verifyDepsBeforeRun to `install`, so `pnpm exec` / `pnpm run` fire an implicit
# install mid-build that reaches the registry and prunes the layer below it. That layer is the
# authority here; a build must never re-resolve dependencies.
ENV pnpm_config_verify_deps_before_run=false

# Stage 1: prune the monorepo to @repo/docs and api. api is pulled in so the docs
# build can run api's offline OpenAPI/Redoc generator (no running hub needed).
FROM base AS pruner
WORKDIR /app
# Hard pin (see apps/api/Dockerfile): an unpinned turbo re-prunes each release and
# cold-rebuilds every layer below. Bump alongside the root turbo devDependency.
RUN pnpm add -g turbo@2.7.5
# The build context is a bind mount, not a layer: see apps/api/Dockerfile.
RUN --mount=type=bind,target=/src \
    cd /src && turbo prune @repo/docs api --docker --out-dir /app/out && \
    cp .pnpmfile.cjs pnpm-lock.yaml /app/out/json/

# Its own stage, so the repair re-runs only when a manifest or the lockfile changes: see apps/api/Dockerfile.
FROM base AS lockfile
WORKDIR /app
COPY --from=pruner /app/out/json/ .
# pnpm prunes the root lockfile, because turbo's pruned lockfile lacks vitest: see apps/api/Dockerfile.
RUN pnpm install --lockfile-only --fix-lockfile

# Stage 2: install deps, build the SPA, generate the Redoc reference, assemble dist.
FROM base AS builder
WORKDIR /app
COPY --from=lockfile /app/ .
RUN pnpm install --frozen-lockfile
COPY --from=pruner /app/out/full/ .
# Vite bundles @repo/ui from source, so no separate package build is needed.
ENV NODE_OPTIONS="--max-old-space-size=4096"
# Build-time public config (Vite inlines import.meta.env at build). Override to point
# the "Edit on GitHub" links at your fork or mirror.
ARG VITE_DOCS_EDIT_BASE=""
ENV VITE_DOCS_EDIT_BASE=$VITE_DOCS_EDIT_BASE
# Build the docs SPA and api's workspace dependencies (api^... = api's deps, not api
# itself). The offline generator imports those packages' built dist/ and the Prisma
# client (produced by the database build), so they must exist before it runs; api's
# own nest build is not needed.
# api#docs:generate is that generator: it writes the public API reference to
# apps/api/openapi/{public.json,index.html}. As a turbo task it runs beside the SPA build, and a
# build with no change in api or its dependencies restores the reference from the cache.
# The remote cache guard, noCheck and the digests: see apps/api/Dockerfile.
ARG TURBO_API
ARG TURBO_TEAM
RUN --mount=type=secret,id=turbo_token --mount=type=secret,id=turbo_sig --mount=type=secret,id=ci_ca_bundle \
    --mount=type=bind,source=scripts/docker/turbo-build.sh,target=/usr/local/lib/image-build/turbo-build.sh \
    sh /usr/local/lib/image-build/turbo-build.sh --digest plugin-docs -- build api#docs:generate --filter=@repo/docs --filter=api^...
# Bundle Redoc under /api so it serves at that path from the static output. The
# generated HTML inlines the spec, so no reference rewrite is needed; public.json
# is copied alongside for direct access.
RUN mkdir -p apps/docs/dist/api && \
    cp apps/api/openapi/index.html apps/docs/dist/api/index.html && \
    cp apps/api/openapi/public.json apps/docs/dist/api/public.json

# Stage 3: static runtime. Node serving the built SPA (plus /api) over plain HTTP on
# $PORT (default 8080) via sirv. --single gives SPA history fallback; real files like
# /api/index.html are still served directly. Put TLS and routing at your edge.
FROM node:24-slim AS runner
ENV PORT=8080
ENV NODE_ENV=production
WORKDIR /app
RUN npm install -g sirv-cli@3.0.1
COPY --from=builder /app/apps/docs/dist ./dist
EXPOSE 8080
CMD ["sh", "-c", "sirv dist --single --host 0.0.0.0 --port $PORT"]
