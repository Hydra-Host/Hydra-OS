import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, Prisma, type PrismaClient } from '../index.js';

const connectionString = process.env.DATABASE_URL;

// A bridge id no other fixture uses, so cleanup can never reach real history.
const bridgeId = 'schema-test-bridge-commissioning';

// One entry per job pass: setup.bootstrapHost runs twice per bundle (first pass, then finalizer).
const jobPasses = [
  {
    operation: 'setup.bootstrapHost',
    status: 'delivered',
    startedAt: '2026-11-06T12:00:00.000Z',
    updatedAt: '2026-11-06T12:04:00.000Z',
  },
  {
    operation: 'setup.bootstrapHost',
    status: 'skipped',
    reason: 'the Nomad cert job did not deliver',
    startedAt: '2026-11-06T12:05:00.000Z',
    updatedAt: '2026-11-06T12:05:00.000Z',
  },
];

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe.skipIf(!connectionString)('BridgeCommissioningRun schema', () => {
  let prisma: PrismaClient;
  const createdRunIds: string[] = [];

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    // Events go first so a run deleted by an earlier assertion leaves nothing behind.
    await prisma.bridgeCommissioningRunEvent.deleteMany({ where: { runId: { in: createdRunIds } } });
    await prisma.bridgeCommissioningRun.deleteMany({ where: { bridgeId } });
    await prisma.$disconnect();
  });

  async function openRun(trigger: 'ON_CONNECT' | 'RERUN' | 'ROTATION', jobs?: Prisma.InputJsonValue): Promise<string> {
    const id = randomUUID();
    createdRunIds.push(id);
    await prisma.bridgeCommissioningRun.create({
      data: {
        id,
        bridgeId,
        trigger,
        startedAt: new Date('2026-11-06T12:00:00.000Z'),
        ...(jobs === undefined ? {} : { jobs }),
      },
    });
    return id;
  }

  it('accepts no foreign key on bridgeId so a run outlives the bridge it names', async () => {
    const rows = await prisma.$queryRaw<Array<{ constraint_name: string }>>`
      SELECT tc.constraint_name
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
      WHERE tc.table_name = 'BridgeCommissioningRun' AND tc.constraint_type = 'FOREIGN KEY'
    `;

    expect(rows).toEqual([]);
  });

  it('deletes the events of a deleted run: the foreign key cascades', async () => {
    const rows = await prisma.$queryRaw<Array<{ delete_rule: string }>>`
      SELECT rc.delete_rule
      FROM information_schema.referential_constraints rc
      JOIN information_schema.table_constraints tc
        ON tc.constraint_name = rc.constraint_name AND tc.constraint_schema = rc.constraint_schema
      WHERE tc.table_name = 'BridgeCommissioningRunEvent' AND tc.constraint_type = 'FOREIGN KEY'
    `;

    expect(rows).toEqual([{ delete_rule: 'CASCADE' }]);
  });

  it('indexes history by bridge with the newest start first', async () => {
    const rows = await prisma.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes
      WHERE tablename = 'BridgeCommissioningRun' AND indexname = 'BridgeCommissioningRun_bridgeId_startedAt_idx'
    `;

    expect(rows).toHaveLength(1);
    expect(rows[0]?.indexdef).toContain('("bridgeId", "startedAt" DESC)');
  });

  it('defaults the jobs column to an empty pass list', async () => {
    const id = await openRun('ON_CONNECT');

    const row = await prisma.bridgeCommissioningRun.findUniqueOrThrow({ where: { id } });

    expect(row.jobs).toEqual([]);
    expect(row.outcome).toBeNull();
  });

  it('mints each event id in the database and drops both events with their run', async () => {
    const runId = await openRun('ON_CONNECT');
    const first = await prisma.bridgeCommissioningRunEvent.create({
      data: { runId, seq: 1, type: 'run_started', ts: new Date('2026-11-06T12:00:00.000Z') },
    });
    const second = await prisma.bridgeCommissioningRunEvent.create({
      data: { runId, seq: 2, type: 'run_completed', ts: new Date('2026-11-06T12:04:00.000Z') },
    });

    expect(first.id).toMatch(UUID_PATTERN);
    expect(second.id).toMatch(UUID_PATTERN);
    expect(second.id).not.toBe(first.id);

    await prisma.bridgeCommissioningRun.delete({ where: { id: runId } });

    expect(await prisma.bridgeCommissioningRunEvent.count({ where: { runId } })).toBe(0);
  });

  it('round-trips every job pass in the jobs column, duplicates and reasons included', async () => {
    const id = await openRun('RERUN', jobPasses as unknown as Prisma.InputJsonValue);

    const row = await prisma.bridgeCommissioningRun.findUniqueOrThrow({ where: { id } });

    expect(row.jobs).toEqual(jobPasses);
  });

  it.each([
    ['COMPLETE', 'ON_CONNECT', { delivered: 5, skipped: 1, failed: 0 }, null, null],
    ['FAILED', 'RERUN', { delivered: 2, skipped: 0, failed: 1 }, 'dispatch timed out', null],
    ['INTERRUPTED', 'ROTATION', { delivered: 1, skipped: 0, failed: 0 }, null, new Date('2026-11-06T12:03:00.000Z')],
  ] as const)(
    'round-trips the %s verdict columns of a closed %s run',
    async (outcome, trigger, counts, failureReason, interruptedAt) => {
      const id = await openRun(trigger);
      const endedAt = new Date('2026-11-06T12:04:00.000Z');

      await prisma.bridgeCommissioningRun.update({
        where: { id },
        data: { outcome, endedAt, interruptedAt, failureReason, ...counts },
      });
      const row = await prisma.bridgeCommissioningRun.findUniqueOrThrow({ where: { id } });

      expect(row).toMatchObject({ trigger, outcome, endedAt, interruptedAt, failureReason, ...counts });
    },
  );

  it('round-trips the step report on an event and reads a run narration back in seq order', async () => {
    const runId = await openRun('ON_CONNECT');
    const steps = [
      { step: 'stage', status: 'changed', detail: 'wrote 2 files' },
      { step: 'reload', status: 'unchanged' },
    ];
    // Written out of order on purpose: the read must order by seq, not by insertion.
    await prisma.bridgeCommissioningRunEvent.create({
      data: { runId, seq: 3, type: 'run_completed', ts: new Date('2026-11-06T12:04:00.000Z') },
    });
    await prisma.bridgeCommissioningRunEvent.create({
      data: { runId, seq: 1, type: 'run_started', ts: new Date('2026-11-06T12:00:00.000Z') },
    });
    await prisma.bridgeCommissioningRunEvent.create({
      data: {
        runId,
        seq: 2,
        type: 'job_update',
        operation: 'setup.deliverZoneFacts',
        status: 'delivered',
        steps,
        ts: new Date('2026-11-06T12:02:00.000Z'),
      },
    });

    const events = await prisma.bridgeCommissioningRunEvent.findMany({ where: { runId }, orderBy: { seq: 'asc' } });

    expect(events.map((e) => e.type)).toEqual(['run_started', 'job_update', 'run_completed']);
    expect(events[1]?.steps).toEqual(steps);
    expect(events[0]?.steps).toBeNull();
  });

  it('lists a bridge history newest start first', async () => {
    const older = await openRun('ON_CONNECT');
    const newer = randomUUID();
    createdRunIds.push(newer);
    await prisma.bridgeCommissioningRun.create({
      data: { id: newer, bridgeId, trigger: 'RERUN', startedAt: new Date('2026-11-07T12:00:00.000Z') },
    });

    const rows = await prisma.bridgeCommissioningRun.findMany({
      where: { bridgeId, id: { in: [older, newer] } },
      orderBy: { startedAt: 'desc' },
    });

    expect(rows.map((r) => r.id)).toEqual([newer, older]);
  });
});
