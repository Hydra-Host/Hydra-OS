# syntax=docker/dockerfile:1

ARG VERSION=0.0.0-dev

# Base image with pnpm
FROM node:24.22-alpine@sha256:116b800c3754b440ee0aa3ed2f20f5bf3d99a554bfd9adeea09ea8017f6e85f5 AS base
# Pin must match the workspace packageManager (package.json) and apps/zctrl/Dockerfile.
RUN corepack enable && corepack install -g pnpm@11.21.0
# pnpm 11 defaults verifyDepsBeforeRun to `install`, so `pnpm exec` / `pnpm run` fire an implicit
# install mid-build that reaches the registry and prunes the layer below it. That layer is the
# authority here; a build must never re-resolve dependencies.
ENV pnpm_config_verify_deps_before_run=false

# community plugins: docker buildx build --build-context operator-plugins=<root dir> replaces this stage.
# the marker keeps the cache key of the operator-root RUN apart from a build context's: an empty stage reuses the last root copied.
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
RUN npm install -g --ignore-scripts turbo@2.9.14
# Prune both api and web since api serves web's static files.
# turbo leaves .pnpmfile.cjs out of the pruned tree, and the lockfile records that file's checksum.
# The build context is a bind mount, not a layer: `COPY . .` writes every file of the context again
# on each build. The stage holds only the pruned tree and the root files that a later stage copies.
RUN --mount=type=bind,target=/src \
    cd /src && turbo prune api web --docker --out-dir /app/out && \
    cp .pnpmfile.cjs pnpm-lock.yaml /app/out/json/ && \
    cp LICENSE NOTICE THIRD-PARTY-LICENSES.md /app/

# The repair reads only out/json. BuildKit keys a COPY from a stage by content, so in its own
# stage the repair re-runs only when a manifest or the lockfile changes.
FROM base AS lockfile
WORKDIR /app
COPY --from=pruner /app/out/json/ .
# pnpm prunes the root lockfile, so nothing is resolved again. turbo's pruned lockfile lacks vitest
# (2.9.14 does not read a versioned override, vitest@4), and a repair of it takes the newest release.
RUN pnpm --lockfile-only --fix-lockfile install

# Stage 2: Install dependencies
FROM base AS deps
WORKDIR /app

# Install OpenSSL for Prisma
RUN apk upgrade --no-cache && apk add --no-cache openssl=~3.5

# First install dependencies (as they change less often)
COPY --from=lockfile /app/ .
# `pnpm deploy` makes the third-party tree of the api deploy here, from the manifests and the lockfile
# alone: in the RUN that fills the store pnpm clones or links the files, and a source change does not
# make the tree again. The runner copies it from this stage, so BuildKit neither hashes nor exports
# it after a source change.
# A workspace package is only its package.json at this point, so those go: the deploy step of the
# build stage puts in the built packages.
RUN pnpm --frozen-lockfile install && \
    pnpm --config.trustLockfile=true --filter=api deploy --prod /api-deps && \
    rm -rf /api-deps/node_modules/@repo /api-deps/node_modules/@hydrahost

# Stage 3: Build
FROM deps AS installer

# Copy source code and build
COPY --from=pruner /app/out/full/ .

# the operator root; without a build context it holds no package.json, and the install below does nothing.
# The named context bypasses the root .dockerignore, so the same RUN that copies the root removes the repository folders, env files and key files,
# and no layer holds them (BuildKit's COPY --exclude is not parsed by the pinned hadolint).
# The .npmrc files stay for the install and are removed after it, before the root is copied into the image.
RUN --mount=type=bind,from=operator-plugins,target=/operator-root \
    mkdir -p /app/plugins && cp -a /operator-root/. /app/plugins/ && \
    find /app/plugins \( -name '.git' -o -name '.secrets' -o -name 'certs' -o -name '.env' -o -name '.env.*' -o -name 'env.sh' -o -name '*.pem' -o -name '*.key' -o -name '*.p12' -o -name '*.pfx' -o -name 'ssh_host_*_key' -o -name 'id_rsa' -o -name 'id_ed25519' -o -name 'id_ecdsa' \) -prune -exec rm -rf {} +
RUN if [ -f /app/plugins/package.json ]; then \
      { test -f /app/plugins/pnpm-workspace.yaml || { echo "the operator root has no pnpm-workspace.yaml; run pnpm plugins:root init" >&2; exit 1; }; } && \
      rm -rf /app/plugins/node_modules /app/plugins/.hydraos && \
      pnpm --dir /app/plugins install --frozen-lockfile && \
      find /app/plugins -path /app/plugins/node_modules -prune -o -name .npmrc -exec rm -f {} +; \
    fi

# Build both api and web apps; turbo's @repo/database#build depends on db:generate,
# so a separate generate here would only do the work twice.
# Bump Node heap from the default ~2GB: one plugin's tsc build runs out of it.
ENV NODE_OPTIONS="--max-old-space-size=4096"
# scripts/docker/turbo-build.sh takes the cache credentials when they are there and emits with noCheck
# only then: the Typecheck job owns type errors, and react-spa.json does not extend base.json, so the
# SPA builds keep their tsc check. A build with no credentials keeps the check. --digest operator-root
# exports the digest of the operator root because a tree with no git hashes no $TURBO_ROOT$ input.
ARG TURBO_API
ARG TURBO_TEAM
# the web build bakes in the brand, which the base preset can choose
ARG HYDRAOS_BASE_PRESET=""
RUN --mount=type=secret,id=turbo_token --mount=type=secret,id=turbo_sig --mount=type=secret,id=ci_ca_bundle \
    --mount=type=bind,source=scripts/docker/turbo-build.sh,target=/usr/local/lib/image-build/turbo-build.sh \
    sh /usr/local/lib/image-build/turbo-build.sh --digest operator-root -- build --filter=api --filter=web

# Rewrite workspace exports from dev src/*.ts to built dist — before the deploy,
# so the deploy tree inherits the corrected manifests.
RUN node -e "const fs=require('fs'); const targets=['./packages/database/package.json','./packages/auth/package.json','./packages/sso/package.json','./packages/utils/package.json','./packages/active-record/package.json','./packages/crypto/package.json','./packages/lifecycle/package.json','./packages/telemetry/package.json']; for (const p of targets){const pkg=JSON.parse(fs.readFileSync(p,'utf8')); pkg.main='./dist/index.js'; pkg.types='./dist/index.d.ts'; if(pkg.exports && pkg.exports['.']){pkg.exports['.'].import='./dist/index.js'; pkg.exports['.'].require='./dist/index.js'; pkg.exports['.'].types='./dist/index.d.ts';} fs.writeFileSync(p, JSON.stringify(pkg, null, 2)+'\n');}"

# `pnpm deploy --prod` materializes apps/api + its full workspace dep graph, so new api deps land
# in the image automatically (a missed COPY once shipped a boot-crashing image: MODULE_NOT_FOUND
# @repo/telemetry). injectWorkspacePackages picks the lockfile-driven deploy; --legacy re-resolved
# every range from the registry instead.
# scripts/docker/deploy-tree.sh splits this deploy into the third-party part (the deps stage) and the
# rest (item 5 of "Image build stages" in docs/architecture/ci.md); the runner copies the rest from
# /out, not a path in / (item 9).
# A plugin backend loads only when its plugin is enabled, so docker-deploy-check.cjs is the one
# step that finds a package that such a backend requires and the tree lacks. The checks read
# /api-deps, which holds the complete tree at that point.
RUN --mount=type=bind,source=scripts/docker/deploy-tree.sh,target=/usr/local/lib/image-build/deploy-tree.sh \
    sh /usr/local/lib/image-build/deploy-tree.sh assemble api api && \
    test -f /api-deps/dist/main.js && \
    test -d /api-deps/node_modules/@repo/database/generated && \
    node apps/api/docker-deploy-check.cjs /api-deps && \
    HYDRAOS_PLUGIN_ROOT=/app/plugins node -e "['@repo/lifecycle','@repo/telemetry','@repo/database','@repo/auth','@repo/sso','@repo/active-record','@repo/crypto','@repo/hub-zctrl-protocol','@repo/utils','@repo/api-client','@repo/stack-core','@hydrahost/plugins-config'].forEach(m=>{const r=require.resolve(m,{paths:['/api-deps']}); if(!r.endsWith('.js')) throw new Error(m+' resolves to non-JS: '+r);}); require(require.resolve('@hydrahost/plugins-config',{paths:['/api-deps']})).loadPluginsConfig(undefined,{strict:true})" && \
    sh /usr/local/lib/image-build/deploy-tree.sh split api && \
    mkdir /out/operator-root && \
    if [ -f /app/plugins/package.json ]; then cp -a /app/plugins /out/operator-root/plugins; fi

# Stage 4: Production runner
FROM base AS runner
WORKDIR /app

# Install OpenSSL for Prisma runtime
RUN apk upgrade --no-cache && apk add --no-cache openssl=~3.5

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
# The third-party tree comes first, from the deps stage: its layer changes only with the lockfile.
COPY --from=deps --chown=nestjs:nodejs /api-deps/ ./apps/api/
# Ship the schema + migrations + prisma config so the entrypoint can run
# `prisma migrate deploy` on start (see docker-entrypoint.sh). prisma.config.ts
# resolves the schema folder and the DATABASE_URL datasource at runtime.
COPY --from=installer --chown=nestjs:nodejs /app/packages/database/prisma ./packages/database/prisma
COPY --from=installer --chown=nestjs:nodejs /app/packages/database/prisma.config.ts ./packages/database/prisma.config.ts
# Image gate: the migrate CLI must start and load prisma.config.ts and the schema through the link.
# It reads only the third-party tree and the schema, so it stands above the copies that a source
# change repeats.
RUN cd /app/packages/database && CHECKPOINT_DISABLE=1 /app/node_modules/.bin/prisma validate

COPY --from=installer --chown=nestjs:nodejs /out/api-deploy ./apps/api
COPY --from=installer --chown=nestjs:nodejs /app/apps/web/dist ./apps/web/dist
COPY --from=installer --chown=nestjs:nodejs /out/operator-root/ ./

# The operator file's JSON schema, at the path the plugin install guide gives for `$schema`.
COPY --from=installer --chown=nestjs:nodejs /app/packages/plugins-config/dist/hydraos.config.schema.json ./packages/plugins-config/dist/hydraos.config.schema.json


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
ENV HYDRAOS_DOCS_URL=""

EXPOSE 3000

ENTRYPOINT ["/app/docker-entrypoint.sh"]
