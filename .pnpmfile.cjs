// pnpm links an optional peer into a package's production closure when any workspace project installs it,
// dev dependencies included. pnpm 11 has no setting for it, and an override leaves the peerDependenciesMeta entry.
const UNUSED_OPTIONAL_PEERS = {
  'better-auth': ['vitest', 'drizzle-kit', 'drizzle-orm', 'better-sqlite3', 'mysql2', 'solid-js'],
  '@better-auth/drizzle-adapter': ['drizzle-orm'],
  '@nestjs/serve-static': ['fastify'],
  '@prisma/client': ['typescript'],
  prisma: ['typescript', 'better-sqlite3'],
  valibot: ['typescript'],
};

function readPackage(pkg) {
  const unused = UNUSED_OPTIONAL_PEERS[pkg.name];
  if (!unused) return pkg;
  for (const name of unused) {
    if (pkg.peerDependencies) delete pkg.peerDependencies[name];
    if (pkg.peerDependenciesMeta) delete pkg.peerDependenciesMeta[name];
  }
  return pkg;
}

module.exports = { hooks: { readPackage } };
