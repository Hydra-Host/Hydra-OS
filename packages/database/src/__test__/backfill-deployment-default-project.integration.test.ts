import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type Prisma, type PrismaClient } from '../index.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261107110000_backfill_deployment_default_project/migration.sql', import.meta.url),
  'utf8',
);

class Rollback extends Error {}

describe.skipIf(!connectionString)('backfill deployment default project migration (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString ?? '' });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  async function seed(tx: Prisma.TransactionClient) {
    const tag = `backfill-default-project-${Date.now()}`;
    const org = async (name: string) =>
      (
        await tx.organization.create({
          data: { name: `${tag}-${name}`, tenantType: 'DemandCustomer' },
          select: { id: true },
        })
      ).id;

    const withDefault = await org('with-default');
    const withoutDefault = await org('without-default');
    const withSoftDeletedDefault = await org('soft-deleted-default');
    const deployer = await tx.user.create({ data: { email: `${tag}@example.test` }, select: { id: true } });

    const project = async (organizationId: string, name: string, isDefault: boolean, deletedAt: Date | null = null) =>
      (
        await tx.deploymentProject.create({
          data: { name, isDefault, organizationId, deletedAt },
          select: { id: true },
        })
      ).id;

    const activeDefault = await project(withDefault, 'Legacy Default', true);
    const namedProject = await project(withDefault, 'Named', false);
    const softDeletedDefault = await project(withSoftDeletedDefault, 'Retired Default', true, new Date());

    let deploymentSeq = 0;

    const deployment = async (customerId: string, overrides: { endDate?: Date; projectId?: string } = {}) => {
      const server = await tx.server.create({
        data: { device: { create: { name: `${tag}-${Math.random()}` } } },
        select: { id: true },
      });
      const row = await tx.deployment.create({
        data: {
          nickname: `${tag}-deployment-${++deploymentSeq}`,
          startDate: new Date(),
          type: 'SELF_SERVICE',
          serverId: server.id,
          deployerId: deployer.id,
          customerId,
          deploymentProjectId: overrides.projectId ?? null,
          endDate: overrides.endDate ?? null,
        },
        select: { id: true },
      });
      return row.id;
    };

    return {
      withDefault,
      withoutDefault,
      withSoftDeletedDefault,
      activeDefault,
      namedProject,
      softDeletedDefault,
      activeOrphan: await deployment(withDefault),
      endedOrphan: await deployment(withDefault, { endDate: new Date() }),
      assigned: await deployment(withDefault, { projectId: namedProject }),
      secondOrgOrphan: await deployment(withoutDefault),
      softDeletedOrgOrphan: await deployment(withSoftDeletedDefault),
    };
  }

  type Seeded = Awaited<ReturnType<typeof seed>>;

  async function readState(tx: Prisma.TransactionClient, seeded: Seeded) {
    const organizationIds = [seeded.withDefault, seeded.withoutDefault, seeded.withSoftDeletedDefault];
    return {
      deployments: await tx.deployment.findMany({
        where: { customerId: { in: organizationIds } },
        select: { id: true, deploymentProjectId: true },
        orderBy: { id: 'asc' },
      }),
      projects: await tx.deploymentProject.findMany({
        where: { organizationId: { in: organizationIds } },
        select: { id: true, name: true, isDefault: true, deletedAt: true, organizationId: true },
        orderBy: { id: 'asc' },
      }),
    };
  }

  type State = Awaited<ReturnType<typeof readState>>;

  async function replay<T>(body: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    let result: T | undefined;
    await prisma
      .$transaction(
        async (tx) => {
          result = await body(tx);
          throw new Rollback();
        },
        { timeout: 60_000 },
      )
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    if (result === undefined) throw new Error('replay produced no result');
    return result;
  }

  const projectOf = (state: State, deploymentId: string) =>
    state.deployments.find((row) => row.id === deploymentId)?.deploymentProjectId;
  const activeProjectsOf = (state: State, organizationId: string) =>
    state.projects.filter((row) => row.organizationId === organizationId && row.deletedAt === null);

  it('assigns every orphan to its org active default, creating one only where the org has none', async () => {
    const { seeded, state } = await replay(async (tx) => {
      const seeded = await seed(tx);
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      return { seeded, state: await readState(tx, seeded) };
    });

    expect(projectOf(state, seeded.activeOrphan)).toBe(seeded.activeDefault);
    expect(projectOf(state, seeded.endedOrphan)).toBe(seeded.activeDefault);
    expect(projectOf(state, seeded.assigned)).toBe(seeded.namedProject);
    expect(activeProjectsOf(state, seeded.withDefault)).toHaveLength(2);

    const created = activeProjectsOf(state, seeded.withoutDefault);
    expect(created).toEqual([expect.objectContaining({ name: 'Default Project', isDefault: true })]);
    expect(projectOf(state, seeded.secondOrgOrphan)).toBe(created[0]?.id);

    const replacing = activeProjectsOf(state, seeded.withSoftDeletedDefault);
    expect(replacing).toEqual([expect.objectContaining({ name: 'Default Project', isDefault: true })]);
    expect(projectOf(state, seeded.softDeletedOrgOrphan)).toBe(replacing[0]?.id);
    expect(projectOf(state, seeded.softDeletedOrgOrphan)).not.toBe(seeded.softDeletedDefault);
  });

  it('is a no-op on a second run', async () => {
    const { first, second } = await replay(async (tx) => {
      const seeded = await seed(tx);
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      const first = await readState(tx, seeded);
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      return { first, second: await readState(tx, seeded) };
    });

    expect(second).toEqual(first);
  });
});
