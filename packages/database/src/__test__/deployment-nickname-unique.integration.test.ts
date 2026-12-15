import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPrismaClient,
  DEPLOYMENT_ACTIVE_NICKNAME_INDEX,
  isDeploymentNicknameTaken,
  isUniqueViolation,
  isUniqueViolationOf,
  type PrismaClient,
} from '../index.js';
import { rolledBack, type Tx } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL(
    '../../prisma/migrations/20261208120000_deployment_nickname_unique_per_customer/migration.sql',
    import.meta.url,
  ),
  'utf8',
);

const LONG_NAME = 'n'.repeat(100);

describe.skipIf(!connectionString)('deployment nickname unique per customer migration (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString ?? '' });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  const replay = <T>(body: (tx: Tx) => Promise<T>) => rolledBack(prisma, body, { timeout: 60_000 });

  async function fixture(tx: Tx) {
    const tag = `nickname-unique-${Date.now()}-${Math.random()}`;
    const org = async (name: string) =>
      (
        await tx.organization.create({
          data: { name: `${tag}-${name}`, tenantType: 'DemandCustomer' },
          select: { id: true },
        })
      ).id;
    const orgA = await org('a');
    const orgB = await org('b');
    const deployer = await tx.user.create({ data: { email: `${tag}@example.test` }, select: { id: true } });
    let day = 0;
    const deployment = async (customerId: string, nickname: string, endDate: Date | null = null) => {
      const server = await tx.server.create({
        data: { device: { create: { name: `${tag}-${Math.random()}` } } },
        select: { id: true },
      });
      const row = await tx.deployment.create({
        data: {
          nickname,
          startDate: new Date(Date.UTC(2026, 0, 1 + ++day)),
          type: 'SELF_SERVICE',
          serverId: server.id,
          deployerId: deployer.id,
          customerId,
          endDate,
        },
        select: { id: true },
      });
      return row.id;
    };
    return { orgA, orgB, deployment };
  }

  const nicknameOf = async (tx: Tx, id: string) =>
    (await tx.deployment.findUniqueOrThrow({ where: { id }, select: { nickname: true } })).nickname;

  it('keeps the earliest active name per org and suffixes later duplicates with their id', async () => {
    const names = await replay(async (tx) => {
      await tx.$executeRawUnsafe(`DROP INDEX "${DEPLOYMENT_ACTIVE_NICKNAME_INDEX}"`);
      const { orgA, orgB, deployment } = await fixture(tx);
      const first = await deployment(orgA, 'web');
      const second = await deployment(orgA, 'web');
      const squatter = await deployment(orgA, `web-${second}`);
      const third = await deployment(orgA, 'web');
      const ended = await deployment(orgA, 'web', new Date('2026-02-01T00:00:00.000Z'));
      const otherOrg = await deployment(orgB, 'web');
      const blankA = await deployment(orgA, '');
      const blankB = await deployment(orgA, '');
      const longFirst = await deployment(orgA, LONG_NAME);
      const longSecond = await deployment(orgA, LONG_NAME);
      const caseFirst = await deployment(orgA, 'Svc');
      const caseSecond = await deployment(orgA, 'svc');
      const caseSquatter = await deployment(orgA, `SVC-${caseSecond}`);
      const caseThird = await deployment(orgA, 'SVC');

      await tx.$executeRawUnsafe(MIGRATION_SQL);

      const read = (id: string) => nicknameOf(tx, id);
      return {
        ids: { second, third, longSecond, caseSecond, caseThird },
        first: await read(first),
        second: await read(second),
        squatter: await read(squatter),
        third: await read(third),
        ended: await read(ended),
        otherOrg: await read(otherOrg),
        blanks: [await read(blankA), await read(blankB)],
        longFirst: await read(longFirst),
        longSecond: await read(longSecond),
        caseFirst: await read(caseFirst),
        caseSecond: await read(caseSecond),
        caseSquatter: await read(caseSquatter),
        caseThird: await read(caseThird),
        index: await tx.$queryRawUnsafe<{ indexdef: string }[]>(
          `SELECT indexdef FROM pg_indexes WHERE indexname = $1`,
          DEPLOYMENT_ACTIVE_NICKNAME_INDEX,
        ),
      };
    });

    expect(names.first).toBe('web');
    expect(names.second).toBe(`web-${names.ids.second}-1`);
    expect(names.squatter).toBe(`web-${names.ids.second}`);
    expect(names.third).toBe(`web-${names.ids.third}`);
    expect(names.ended).toBe('web');
    expect(names.otherOrg).toBe('web');
    expect(names.blanks).toEqual(['', '']);
    expect(names.longFirst).toBe(LONG_NAME);
    expect(names.longSecond).toHaveLength(100);
    expect(names.longSecond.endsWith(`-${names.ids.longSecond}`)).toBe(true);
    expect(names.caseFirst).toBe('Svc');
    expect(names.caseSecond).toBe(`svc-${names.ids.caseSecond}-1`);
    expect(names.caseSquatter).toBe(`SVC-${names.ids.caseSecond}`);
    expect(names.caseThird).toBe(`SVC-${names.ids.caseThird}`);
    expect(names.index).toHaveLength(1);
    expect(names.index[0]!.indexdef).toContain('lower(nickname)');
    expect(names.index[0]!.indexdef).toContain('WHERE (("endDate" IS NULL) AND (nickname <> \'\'::text))');
  });

  it('rejects a second active name in one org but allows ended, blank and cross-org repeats', async () => {
    const outcome = await replay(async (tx) => {
      const { orgA, orgB, deployment } = await fixture(tx);
      await deployment(orgA, 'api');
      await deployment(orgA, 'api', new Date('2026-02-01T00:00:00.000Z'));
      await deployment(orgB, 'api');
      await deployment(orgA, '');
      await deployment(orgA, '');
      const error = await deployment(orgA, 'api').then(
        () => null,
        (e: unknown) => e,
      );
      return { error };
    });

    expect(isUniqueViolation(outcome.error)).toBe(true);
    expect(isUniqueViolationOf(outcome.error, DEPLOYMENT_ACTIVE_NICKNAME_INDEX)).toBe(true);
    expect(isUniqueViolationOf(outcome.error, 'Deployment_active_server_unique')).toBe(false);
  });

  it('treats names that differ only by case as the same name, in the index and in the shared check', async () => {
    const outcome = await replay(async (tx) => {
      const { orgA, orgB, deployment } = await fixture(tx);
      const web = await deployment(orgA, 'Web');
      await deployment(orgA, 'Old', new Date('2026-02-01T00:00:00.000Z'));
      const taken = (customerId: string, nickname: string, exceptDeploymentId?: string) =>
        isDeploymentNicknameTaken(tx, { customerId, nickname, exceptDeploymentId });
      const checks = {
        sameCase: await taken(orgA, 'Web'),
        otherCase: await taken(orgA, '  wEB '),
        ownName: await taken(orgA, 'web', web),
        otherOrg: await taken(orgB, 'web'),
        endedName: await taken(orgA, 'old'),
        blank: await taken(orgA, '  '),
        unused: await taken(orgA, 'webs'),
      };
      return {
        checks,
        error: await deployment(orgA, 'wEb').then(
          () => null,
          (e: unknown) => e,
        ),
      };
    });

    expect(outcome.checks).toEqual({
      sameCase: true,
      otherCase: true,
      ownName: false,
      otherOrg: false,
      endedName: false,
      blank: false,
      unused: false,
    });
    expect(isUniqueViolationOf(outcome.error, DEPLOYMENT_ACTIVE_NICKNAME_INDEX)).toBe(true);
  });

  it('reads % _ and \\ in a name literally, exactly like the lower(nickname) index', async () => {
    const outcome = await replay(async (tx) => {
      const { orgA, deployment } = await fixture(tx);
      await deployment(orgA, 'Web');
      await deployment(orgA, 'gpu-node-1');
      await deployment(orgA, 'a_b%c\\');
      const taken = (nickname: string) =>
        isDeploymentNicknameTaken(tx, { customerId: orgA, nickname }).catch((e: unknown) => `threw: ${String(e)}`);
      return {
        underscoreWildcard: await taken('w_b'),
        percentWildcard: await taken('web%'),
        underscoreForHyphen: await taken('gpu_node_1'),
        literalMetacharacters: await taken('A_B%C\\'),
        // The index agrees: a name that only wildcard-matches an active one is accepted.
        wildcardInsert: await deployment(orgA, 'gpu_node_1').then(
          () => 'stored',
          (e: unknown) => String(e),
        ),
        // Last: a database error would abort the transaction.
        trailingBackslash: await taken('web\\'),
      };
    });

    expect(outcome).toEqual({
      underscoreWildcard: false,
      percentWildcard: false,
      underscoreForHyphen: false,
      literalMetacharacters: true,
      wildcardInsert: 'stored',
      trailingBackslash: false,
    });
  });
});
