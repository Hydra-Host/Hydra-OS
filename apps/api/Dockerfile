# syntax=docker/dockerfile:1

ARG VERSION=0.0.0-dev

# Base image with pnpm
FROM node:24.22-slim AS base
ENV PNPM_HOME="/pnpm"
# pnpm 11 installs global bins into $PNPM_HOME/bin and refuses `add -g` unless that exact
# directory is on PATH; pnpm 8 used $PNPM_HOME itself. Both are listed so either resolves.
ENV PATH="$PNPM_HOME/bin:$PNPM_HOME:$PATH"
# Pin must match the workspace packageManager (package.json) and apps/zctrl/Dockerfile.
RUN corepack enable && corepack install -g pnpm@11.21.0
# pnpm 11 defaults verifyDepsBeforeRun to `install`, so `pnpm exec` / `pnpm run` fire an implicit
# install mid-build that reaches the registry and prunes the layer below it. That layer is the
# authority here; a build must never re-resolve dependencies.
ENV pnpm_config_verify_deps_before_run=false

# community plugins: docker buildx build --build-context operator-plugins=<root dir> replaces this stage.
# the marker keeps the COPY cache key apart from a build context's: an empty stage reuses the last root copied.
FROM scratch AS operator-plugins
COPY <<EOF /.no-operator-root
EOF

# Stage 1: Prune the monorepo for api and web workspaces
FROM base AS pruner
WORKDIR /app
# Deliberate hard pin (not a workspace-version tracker): an unpinned global turbo
# re-prunes with each upstream release, silently cold-rebuilding every layer below —
# and 2.10.x emits broken pruned lockfiles for some workspace subsets (see
# apps/zctrl/Dockerfile). Bump this pin alongside the root turbo devDependency.
RUN pnpm add -g turbo@2.7.5
COPY . .
# Prune both api and web since api serves web's static files.
# turbo leaves .pnpmfile.cjs out of the pruned tree, and the lockfile records that file's checksum.
RUN turbo prune api web --docker && cp .pnpmfile.cjs pnpm-lock.yaml out/json/
# pnpm prunes the root lockfile, so nothing is resolved again. turbo's pruned lockfile lacks vitest
# (2.7.5 does not read a versioned override, vitest@4), and a repair of it takes the newest release.
RUN cd out/json && pnpm install --lockfile-only --fix-lockfile

# Stage 2: Install dependencies
FROM base AS installer
WORKDIR /app

# Install OpenSSL for Prisma
# hadolint ignore=DL3008
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

# First install dependencies (as they change less often)
COPY --from=pruner /app/out/json/ .
RUN pnpm install --frozen-lockfile

# Copy source code and build
COPY --from=pruner /app/out/full/ .

# the operator root; without a build context it holds no package.json, and the install below does nothing.
COPY --from=operator-plugins / /app/plugins/
RUN if [ -f /app/plugins/package.json ]; then \
      { test -f /app/plugins/pnpm-workspace.yaml || { echo "the operator root has no pnpm-workspace.yaml; run pnpm plugins:root init" >&2; exit 1; }; } && \
      rm -rf /app/plugins/node_modules /app/plugins/.hydraos && \
      pnpm --dir /app/plugins install --frozen-lockfile; \
    fi

# Generate Prisma client and build both api and web apps
# Bump Node heap from the default ~2GB: one plugin's tsc build runs out of it.
ENV NODE_OPTIONS="--max-old-space-size=4096"
# Remote turbo cache: secrets/args are optional — absent (local builds, cache-env
# failure) the guard no-ops and the build runs uncached.
ARG TURBO_API
ARG TURBO_TEAM
# the web build bakes in the brand, which the base preset can choose
ARG HYDRAOS_BASE_PRESET=""
RUN --mount=type=secret,id=turbo_token --mount=type=secret,id=turbo_sig --mount=type=secret,id=ci_ca_bundle \
    if [ -n "$TURBO_API" ] && [ -s /run/secrets/turbo_token ]; then \
      TURBO_TOKEN="$(cat /run/secrets/turbo_token)" && \
      TURBO_REMOTE_CACHE_SIGNATURE_KEY="$(cat /run/secrets/turbo_sig)" && \
      export TURBO_TOKEN TURBO_REMOTE_CACHE_SIGNATURE_KEY && \
      export SSL_CERT_FILE=/run/secrets/ci_ca_bundle && \
      export NODE_EXTRA_CA_CERTS=/run/secrets/ci_ca_bundle; \
    fi && \
    pnpm --filter @repo/database db:generate && \
    pnpm turbo run build --filter=api --filter=web

# Rewrite workspace exports from dev src/*.ts to built dist — before the deploy,
# so the deploy tree inherits the corrected manifests.
RUN node -e "const fs=require('fs'); const targets=['./packages/database/package.json','./packages/auth/package.json','./packages/sso/package.json','./packages/utils/package.json','./packages/active-record/package.json','./packages/crypto/package.json','./packages/lifecycle/package.json','./packages/telemetry/package.json']; for (const p of targets){const pkg=JSON.parse(fs.readFileSync(p,'utf8')); pkg.main='./dist/index.js'; pkg.types='./dist/index.d.ts'; if(pkg.exports && pkg.exports['.']){pkg.exports['.'].import='./dist/index.js'; pkg.exports['.'].require='./dist/index.js'; pkg.exports['.'].types='./dist/index.d.ts';} fs.writeFileSync(p, JSON.stringify(pkg, null, 2)+'\n');}"

# `pnpm deploy --prod` materializes apps/api + its full workspace dep graph into
# /api-deploy, so new api deps land in the image automatically (a missed COPY once
# shipped a boot-crashing image: MODULE_NOT_FOUND @repo/telemetry). injectWorkspacePackages picks
# the lockfile-driven deploy; --legacy re-resolved every range from the registry instead.
# A plugin backend loads only when its plugin is enabled, so docker-deploy-check.cjs is the one
# step that finds a package that such a backend requires and the tree lacks.
RUN pnpm --config.trustLockfile=true --filter=api deploy --prod /api-deploy && \
    test -f /api-deploy/dist/main.js && \
    test -d /api-deploy/node_modules/@repo/database/generated && \
    node apps/api/docker-deploy-check.cjs /api-deploy && \
    HYDRAOS_PLUGIN_ROOT=/app/plugins node -e "['@repo/lifecycle','@repo/telemetry','@repo/database','@repo/auth','@repo/sso','@repo/active-record','@repo/crypto','@repo/hub-zctrl-protocol','@repo/utils','@repo/api-client','@repo/stack-core','@hydrahost/plugins-config'].forEach(m=>{const r=require.resolve(m,{paths:['/api-deploy']}); if(!r.endsWith('.js')) throw new Error(m+' resolves to non-JS: '+r);}); require(require.resolve('@hydrahost/plugins-config',{paths:['/api-deploy']})).loadPluginsConfig(undefined,{strict:true})"

# only a root with a package.json reaches the runner, so an image built without one keeps the same /app tree.
RUN mkdir -p /operator-root && if [ -f /app/plugins/package.json ]; then cp -a /app/plugins /operator-root/plugins; fi

# Stage 4: Production runner
FROM base AS runner
WORKDIR /app

# Install OpenSSL for Prisma runtime
# hadolint ignore=DL3008
RUN apt-get update -y && apt-get install -y --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*

# Don't run as root
RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nestjs

# The api's deploy tree is the image's only dependency tree. The migrate jobs run
# /app/node_modules/.bin/prisma, and prisma.config.ts imports prisma/config: both resolve through this link.
RUN ln -s apps/api/node_modules /app/node_modules

# Copy entrypoint that generates runtime env-config.js for the SPA
COPY --chmod=755 apps/api/docker-entrypoint.sh /app/docker-entrypoint.sh

USER nestjs

# The api and its full workspace-dependency forest, self-contained (see the deploy above): the
# workspace packages and the plugins load from this tree, so no copy of packages/ ships beside it.
COPY --from=installer --chown=nestjs:nodejs /api-deploy ./apps/api
COPY --from=installer --chown=nestjs:nodejs /app/apps/web/dist ./apps/web/dist
COPY --from=installer --chown=nestjs:nodejs /operator-root/ ./

# The operator file's JSON schema, at the path the plugin install guide gives for `$schema`.
COPY --from=installer --chown=nestjs:nodejs /app/packages/plugins-config/dist/hydraos.config.schema.json ./packages/plugins-config/dist/hydraos.config.schema.json

# Ship the schema + migrations + prisma config so the entrypoint can run
# `prisma migrate deploy` on start (see docker-entrypoint.sh). prisma.config.ts
# resolves the schema folder and the DATABASE_URL datasource at runtime.
COPY --from=installer --chown=nestjs:nodejs /app/packages/database/prisma ./packages/database/prisma
COPY --from=installer --chown=nestjs:nodejs /app/packages/database/prisma.config.ts ./packages/database/prisma.config.ts
# Image gate: the migrate CLI must start and load prisma.config.ts and the schema through the link.
RUN cd /app/packages/database && CHECKPOINT_DISABLE=1 /app/node_modules/.bin/prisma validate

# Ship license/attribution files in the runtime image (turbo prune drops root files).
COPY --from=pruner --chown=nestjs:nodejs /app/LICENSE /app/NOTICE /app/THIRD-PARTY-LICENSES.md ./

WORKDIR /app/apps/api

ENV NODE_ENV=production
# The lowest hydraos config layer: the recommended preset grants the public plugins their declared
# capabilities; the managed build names its own preset, which extends it.
ARG HYDRAOS_BASE_PRESET="@hydrahost/preset-recommended"
ENV HYDRAOS_BASE_PRESET=$HYDRAOS_BASE_PRESET
# the operator root from the build context; an image built without one has no /app/plugins.
ENV HYDRAOS_PLUGIN_ROOT=/app/plugins

# Declared last so a version bump re-keys no layer above; read at boot by src/constants.ts.
ARG VERSION
ENV HYDRAOS_VERSION=${VERSION}

# Docs site URL override; empty falls back to getDocsUrl in apps/web/src/lib/runtime-config.ts.
ENV BROKKR_DOCS_URL=""

EXPOSE 3000

ENTRYPOINT ["/app/docker-entrypoint.sh"]
