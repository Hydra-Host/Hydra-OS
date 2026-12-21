// seeds the permission catalog and the system roles one time for a test:int run, before any worker starts.
// vitest calls a globalSetup for the root config and for each project in one process, hence the env flag.
import { createPrismaClient } from '@repo/database';

import { seedPermissions } from '../scripts/rbac/permissions';
import { isReachable, toServerUrl } from './fresh-database';

const SEEDED = 'HYDRAOS_INT_RBAC_SEEDED';

export default async function setup(): Promise<void> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString || process.env[SEEDED]) return;
  if (!process.env.CI && !(await isReachable(toServerUrl(connectionString)))) {
    process.env[SEEDED] = 'skipped';
    console.warn(
      'test:int did not seed RBAC: could not connect to Postgres at DATABASE_URL. A spec that reads DATABASE_URL fails, and a createFreshDatabase spec starts Docker Postgres.',
    );
    return;
  }
  const prisma = createPrismaClient({ connectionString });
  try {
    await seedPermissions(prisma);
  } catch (error) {
    throw new Error('test:int could not seed RBAC: DATABASE_URL must name a migrated database', { cause: error });
  } finally {
    await prisma.$disconnect();
  }
  process.env[SEEDED] = '1';
}
