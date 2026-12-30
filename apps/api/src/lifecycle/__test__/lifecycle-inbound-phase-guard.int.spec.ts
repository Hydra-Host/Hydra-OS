// Proves on a migrated Postgres that an inbound handler which read an older phase cannot write it over a newer one.
// Each test seeds a DISPATCHED provision, keeps a stale copy, lets the other handler move the row, then runs the stale handler.
import { PLUGIN_EVENT_BUS } from '@hydrahost/plugin-sdk';
import { getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { ActiveRecordRegistry } from '@repo/active-record';
import { JobType, LifecycleJobPhase, PrismaClient, PrismaPg, RequestSource } from '@repo/database';
import type { JobResultEnvelope } from '@repo/hub-zctrl-protocol';
import { DeviceTelemetrySync, LIFECYCLE_WATCHDOG_QUEUE, LifecycleJobRecord } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { randomUUID } from 'node:crypto';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { RedisPubSubService } from 'src/events/redis-pubsub.service';
import { NotificationPublisherService } from 'src/notifications/notification-publisher.service';
import { PrismaClient as InjectedPrismaClient } from 'src/prisma/prisma.client';
import { DeviceRecordPublisher } from 'src/zctrl/device-record/device-record-publisher.service';
import { LifecyclePreparationService } from 'src/zctrl/lifecycle/lifecycle-preparation.service';
import type { JobCompletedData } from 'src/zctrl/types/queue.types';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createFreshDatabase, type FreshDatabase } from '../../__test__/fresh-database';
import { LifecycleInboundService } from '../inbound/lifecycle-inbound.service';
import { LifecycleService } from '../lifecycle.service';

const stepResult = (planId: string): JobResultEnvelope => ({
  plan_id: planId,
  step_name: 'prepare_storage',
  operation: 'Partition and format disks',
  status: 'running',
  device_id: '123',
  zone_prefix: 'z',
  event_type: 'stage_changed',
  action_type: 'provision',
  attempt: 0,
  timestamp: Date.now() / 1000,
});

const jobCompleted = (planId: string): JobCompletedData => ({
  plan_id: planId,
  device_id: '123',
  zone_prefix: 'z',
  saga_name: 'provision',
  status: 'complete',
  timestamp: Date.now() / 1000,
});

describe('LifecycleInboundService phase guard (real migrated Postgres)', () => {
  const watchdogAdd = vi.fn();
  let database: FreshDatabase | undefined;
  let prisma: PrismaClient | undefined;
  let service: LifecycleInboundService;

  async function seedDispatchedJob(): Promise<string> {
    const id = randomUUID();
    await prisma!.lifecycleJob.create({
      data: {
        id,
        jobType: JobType.Provision,
        phase: LifecycleJobPhase.DISPATCHED,
        payload: {},
        source: RequestSource.API,
      },
    });
    return id;
  }

  async function phaseOf(id: string): Promise<LifecycleJobPhase> {
    const row = await prisma!.lifecycleJob.findUniqueOrThrow({ where: { id }, select: { phase: true } });
    return row.phase;
  }

  async function readStale(id: string): Promise<LifecycleJobRecord> {
    const job = await LifecycleJobRecord.findByIdUnscoped(id);
    if (!job) throw new Error(`job ${id} was not seeded`);
    return job;
  }

  beforeAll(async () => {
    database = await createFreshDatabase('hydraos_inbound_phase_guard');
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: database.url }) });
    ActiveRecordRegistry.configureForTest(prisma, null);

    const moduleRef = await Test.createTestingModule({
      providers: [
        LifecycleInboundService,
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        { provide: PLUGIN_EVENT_BUS, useValue: { emit: vi.fn(), on: vi.fn(), off: vi.fn() } },
        { provide: InjectedPrismaClient, useValue: prisma },
        { provide: getQueueToken(LIFECYCLE_WATCHDOG_QUEUE), useValue: { add: watchdogAdd } },
        { provide: LifecycleService, useValue: {} },
        { provide: DeviceTokensService, useValue: {} },
        { provide: NotificationPublisherService, useValue: { clearHref: vi.fn() } },
        { provide: RedisPubSubService, useValue: { publish: vi.fn() } },
        { provide: DeviceRecordPublisher, useValue: { writeForDevice: vi.fn() } },
        { provide: LifecyclePreparationService, useValue: { revertRescueBootTarget: vi.fn() } },
        {
          provide: 'LoggerServiceLifecycleInboundService',
          useValue: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
        },
      ],
    }).compile();
    service = moduleRef.get(LifecycleInboundService);
  }, 180_000);

  afterEach(() => {
    vi.restoreAllMocks();
    watchdogAdd.mockClear();
  });

  afterAll(async () => {
    ActiveRecordRegistry.configureForTest(null, null);
    await prisma?.$disconnect();
    await database?.drop();
  }, 60_000);

  it('keeps AWAITING_PHONE_HOME when a step result that read DISPATCHED saves after job.completed', async () => {
    const id = await seedDispatchedJob();
    const stale = await readStale(id);

    await service.applyJobCompleted(jobCompleted(id));
    expect(await phaseOf(id)).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);

    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValueOnce(stale);
    await service.applyStepResult(stepResult(id));

    expect(await phaseOf(id)).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);
    expect(watchdogAdd).toHaveBeenCalledTimes(1);
  });

  it('still reaches AWAITING_PHONE_HOME when job.completed read DISPATCHED and a step result moved the row first', async () => {
    const id = await seedDispatchedJob();
    const stale = await readStale(id);

    await service.applyStepResult(stepResult(id));
    expect(await phaseOf(id)).toBe(LifecycleJobPhase.RUNNING);

    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValueOnce(stale);
    await service.applyJobCompleted(jobCompleted(id));

    expect(await phaseOf(id)).toBe(LifecycleJobPhase.AWAITING_PHONE_HOME);
    expect(watchdogAdd).toHaveBeenCalledTimes(1);
  });

  it('records no phone-home deadline row twice when the stale handler loses', async () => {
    const id = await seedDispatchedJob();
    const stale = await readStale(id);
    await service.applyJobCompleted(jobCompleted(id));

    vi.spyOn(LifecycleJobRecord, 'findByIdUnscoped').mockResolvedValueOnce(stale);
    await service.applyJobCompleted(jobCompleted(id));

    const running = await prisma!.lifecycleJobEvent.count({
      where: { jobId: id, sagaName: 'phone_home', status: 'running' },
    });
    expect(running).toBe(1);
    expect(watchdogAdd).toHaveBeenCalledTimes(1);
  });
});
