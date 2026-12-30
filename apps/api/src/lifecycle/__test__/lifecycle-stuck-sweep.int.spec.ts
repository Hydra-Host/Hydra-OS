// Proves on a migrated Postgres which event of a RUNNING job the stuck sweep reads for its deadline.
// Every job is seeded once, one sweep runs, and each test reads the phase of its own job.
import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { JobType, LifecycleJobPhase, PrismaClient, PrismaPg, RequestSource } from '@repo/database';
import { DeviceTelemetrySync, LIFECYCLE_WATCHDOG_QUEUE } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { randomUUID } from 'node:crypto';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { PrismaClient as InjectedPrismaClient } from 'src/prisma/prisma.client';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createFreshDatabase, type FreshDatabase } from '../../__test__/fresh-database';
import { LifecycleInboundService } from '../inbound/lifecycle-inbound.service';
import { LifecycleService } from '../lifecycle.service';

const MINUTES = 60 * 1000;
const HOURS = 60 * MINUTES;
const IDLE_REASON = 'no zone controller activity while running';
const DEADLINE_REASON = 'step deadline passed with no zone controller activity';

interface SeedEvent {
  sagaName?: string;
  recordedAgo: number;
  occurredAgo?: number;
  deadlineIn?: number | null;
}

const CASES = {
  newestHasNoDeadline: [
    { recordedAgo: 4 * HOURS, deadlineIn: 1 * HOURS },
    { recordedAgo: 3 * HOURS, deadlineIn: null },
  ],
  newestHasFutureDeadline: [
    { recordedAgo: 4 * HOURS, deadlineIn: -2 * HOURS },
    { recordedAgo: 3 * HOURS, deadlineIn: 1 * HOURS },
  ],
  newestHasExpiredDeadline: [
    { recordedAgo: 50 * MINUTES, deadlineIn: 1 * HOURS },
    { recordedAgo: 40 * MINUTES, deadlineIn: -16 * MINUTES },
  ],
  phoneHomeNewerWithExpiredDeadline: [
    { recordedAgo: 3 * HOURS, deadlineIn: 1 * HOURS },
    { sagaName: 'phone_home', recordedAgo: 1 * HOURS, deadlineIn: -30 * MINUTES },
  ],
  phoneHomeNewerWithFutureDeadline: [
    { recordedAgo: 4 * HOURS, deadlineIn: null },
    { sagaName: 'phone_home', recordedAgo: 3 * HOURS, deadlineIn: 1 * HOURS },
  ],
  onlyPhoneHomeRecent: [{ sagaName: 'phone_home', recordedAgo: 10 * MINUTES, deadlineIn: -1 * HOURS }],
  onlyPhoneHomeOld: [{ sagaName: 'phone_home', recordedAgo: 3 * HOURS, deadlineIn: 1 * HOURS }],
  nullDeadlineRecent: [{ recordedAgo: 1 * HOURS, deadlineIn: null }],
  nullDeadlineOld: [{ recordedAgo: 3 * HOURS, deadlineIn: null }],
  tieLaterOccurredExpired: [
    { recordedAgo: 30 * MINUTES, occurredAgo: 32 * MINUTES, deadlineIn: 1 * HOURS },
    { recordedAgo: 30 * MINUTES, occurredAgo: 31 * MINUTES, deadlineIn: -16 * MINUTES },
  ],
  tieLaterOccurredFuture: [
    { recordedAgo: 30 * MINUTES, occurredAgo: 31 * MINUTES, deadlineIn: 1 * HOURS },
    { recordedAgo: 30 * MINUTES, occurredAgo: 32 * MINUTES, deadlineIn: -16 * MINUTES },
  ],
  deadlineBeyondTheLimit: [{ recordedAgo: 25 * HOURS, deadlineIn: 365 * 24 * HOURS }],
  noEvents: [],
} satisfies Record<string, SeedEvent[]>;

type CaseName = keyof typeof CASES;

const lifecyclePrep = { revertRescueBootTarget: vi.fn() };

describe('LifecycleInboundService.sweepStuckJobs deadline read (real migrated Postgres)', () => {
  const jobIds = new Map<string, string>();
  const queries: string[] = [];
  let database: FreshDatabase | undefined;
  let prisma: PrismaClient<'query'> | undefined;
  let swept = 0;

  async function outcome(name: CaseName): Promise<{ phase: LifecycleJobPhase; error: string | null }> {
    return prisma!.lifecycleJob.findUniqueOrThrow({
      where: { id: jobIds.get(name) },
      select: { phase: true, error: true },
    });
  }

  beforeAll(async () => {
    database = await createFreshDatabase('hydraos_stuck_sweep');
    prisma = new PrismaClient({
      adapter: new PrismaPg({ connectionString: database.url }),
      log: [{ emit: 'event', level: 'query' }],
    });
    prisma.$on('query', (event) => queries.push(event.query));
    ActiveRecordRegistry.configureForTest(prisma, null);

    const now = Date.now();
    for (const [name, events] of Object.entries(CASES)) {
      const id = randomUUID();
      jobIds.set(name, id);
      await prisma.lifecycleJob.create({
        data: {
          id,
          jobType: JobType.Reboot,
          phase: LifecycleJobPhase.RUNNING,
          payload: {},
          source: RequestSource.API,
          updatedAt: new Date(now - 26 * HOURS),
        },
      });
      const rows: SeedEvent[] = events;
      await prisma.lifecycleJobEvent.createMany({
        data: rows.map((event, index) => ({
          jobId: id,
          sagaName: event.sagaName ?? 'reboot',
          stepName: `step-${index}`,
          eventType: 'job_result',
          status: 'running',
          deadlineAt: event.deadlineIn == null ? null : new Date(now + event.deadlineIn),
          occurredAt: new Date(now - (event.occurredAgo ?? event.recordedAgo)),
          recordedAt: new Date(now - event.recordedAgo),
        })),
      });
    }

    const moduleRef = await Test.createTestingModule({
      providers: [
        LifecycleInboundService,
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: LifecyclePreparationService, useValue: lifecyclePrep },
        { provide: PLUGIN_EVENT_BUS, useValue: { emit: vi.fn(), on: vi.fn(), off: vi.fn() } },
        { provide: InjectedPrismaClient, useValue: prisma },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: { add: vi.fn() } },
        { provide: LifecycleService, useValue: {} },
        { provide: DeviceTokensService, useValue: {} },
        { provide: NotificationPublisherService, useValue: { clearHref: vi.fn() } },
        { provide: RedisPubSubService, useValue: { publish: vi.fn() } },
        { provide: DeviceRecordPublisher, useValue: { writeForDevice: vi.fn() } },
        {
          provide: 'LoggerServiceLifecycleInboundService',
          useValue: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        },
      ],
    }).compile();

    queries.length = 0;
    swept = await moduleRef.get(LifecycleInboundService).sweepStuckJobs();
  }, 180_000);

  afterAll(async () => {
    ActiveRecordRegistry.configureForTest(null, null);
    await prisma?.$disconnect();
    await database?.drop();
  }, 60_000);

  it('sweeps exactly the stuck jobs of the page', () => {
    expect(swept).toBe(8);
  });

  it.each([
    ['uses the idle rule when the newest event has no deadline and an older one has', 'newestHasNoDeadline', IDLE_REASON],
    ['fails on the expired deadline of the newest event, not the future one of an older event', 'newestHasExpiredDeadline', DEADLINE_REASON],
    ['uses the idle rule when a newer phone-home event has a future deadline', 'phoneHomeNewerWithFutureDeadline', IDLE_REASON],
    ['uses the idle rule for a job whose only event is an old phone-home event', 'onlyPhoneHomeOld', IDLE_REASON],
    ['uses the idle rule for an old event with no deadline', 'nullDeadlineOld', IDLE_REASON],
    ['breaks a recordedAt tie by the later occurredAt, which has the expired deadline', 'tieLaterOccurredExpired', DEADLINE_REASON],
    ['fails a job whose deadline is beyond 24 hours after its event', 'deadlineBeyondTheLimit', DEADLINE_REASON],
  ] satisfies [string, CaseName, string][])('%s', async (_label, name, reason) => {
    await expect(outcome(name)).resolves.toEqual({ phase: LifecycleJobPhase.FAILED, error: reason });
  });

  it.each([
    ['keeps a job on the future deadline of the newest event, not the expired one of an older event', 'newestHasFutureDeadline'],
    ['keeps a job when a newer phone-home event has an expired deadline', 'phoneHomeNewerWithExpiredDeadline'],
    ['keeps a job whose only event is a recent phone-home event with an expired deadline', 'onlyPhoneHomeRecent'],
    ['keeps a job with a recent event that has no deadline', 'nullDeadlineRecent'],
    ['breaks a recordedAt tie by the later occurredAt, which has the future deadline', 'tieLaterOccurredFuture'],
  ] satisfies [string, CaseName][])('%s', async (_label, name) => {
    await expect(outcome(name)).resolves.toEqual({ phase: LifecycleJobPhase.RUNNING, error: null });
  });

  it('fails a job with no event on the idle rule', async () => {
    await expect(outcome('noEvents')).resolves.toEqual({ phase: LifecycleJobPhase.FAILED, error: IDLE_REASON });
  });

  it('reads the newest step events with one ordered query', () => {
    const eventReads = queries.filter((sql) => sql.includes('"LifecycleJobEvent"') && sql.includes('ORDER BY'));
    console.info(`stuck sweep newest-event SQL: ${eventReads.join(' || ')}`);
    expect(eventReads).toHaveLength(1);
  });
});
