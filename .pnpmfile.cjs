// pnpm links an optional peer into a package's production closure when any workspace project installs it,
// dev dependencies included. pnpm 11 has no setting for it, and an override leaves the peerDependenciesMeta entry.
const UNUSED_OPTIONAL_PEERS = {
  'better-auth': ['vitest', 'drizzle-kit', 'drizzle-orm', 'better-sqlite3', 'mysql2', 'solid-js'],
  '@better-auth/drizzle-adapter': ['drizzle-orm'],
  '@nestjs/serve-static': ['fastify'],
  '@prisma/client': ['typescript'],
  nunjucks: ['chokidar'],
  prisma: ['typescript', 'better-sqlite3'],
  valibot: ['typescript'],
};

// drizzle-orm declares every driver it supports as an optional peer; these lists name the ones kept.
const KEPT_OPTIONAL_PEERS = {
  'drizzle-orm': ['pg'],
};

function unusedPeers(pkg) {
  const kept = KEPT_OPTIONAL_PEERS[pkg.name];
  if (kept) {
    const declared = new Set([
      ...Object.keys(pkg.peerDependencies ?? {}),
      ...Object.keys(pkg.peerDependenciesMeta ?? {}),
    ]);
    return [...declared].filter((name) => !kept.includes(name));
  }
  return UNUSED_OPTIONAL_PEERS[pkg.name] ?? [];
}

function readPackage(pkg) {
  for (const name of unusedPeers(pkg)) {
    if (pkg.peerDependencies) delete pkg.peerDependencies[name];
    if (pkg.peerDependenciesMeta) delete pkg.peerDependenciesMeta[name];
  }
  return pkg;
}

module.exports = { hooks: { readPackage } };
