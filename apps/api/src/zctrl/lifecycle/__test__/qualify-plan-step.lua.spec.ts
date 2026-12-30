import { randomUUID } from 'node:crypto';

import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { ServerLifecycleStatus } from '@repo/database';
import { DeviceTelemetrySync, PHONE_HOME_OPERATION } from '@repo/lifecycle';
import { createDeviceTelemetrySyncMock } from '@repo/lifecycle/testing';
import { REDIS_CLIENT } from 'src/common/redis';
import { REDIS_KEYS } from 'src/common/redis/redis-keys';
import { PrismaClient } from 'src/prisma/prisma.client';
import { SanitizationReportService } from 'src/sanitization-reports/sanitization-report.service';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

vi.unmock('ioredis');

import Redis from 'ioredis';

import { DeviceRecordPublisher } from '../../device-record/device-record-publisher.service';
import { ZctrlCommissioningService } from '../commissioning.service';
import { ZctrlDeprovisionService } from '../deprovision.service';
import { LifecyclePreparationService } from '../lifecycle-preparation.service';
import { QualifyOrchestrationService } from '../qualify-orchestration.service';

const DEVICE_ID = '550e8400-e29b-41d4-a716-446655440099';
const NOW = new Date('2026-09-23T21:20:35.000Z');
const BUDGET_MS = 1_800_000;
const REASON = 'ONB-02 The installed OS never phoned home within 30m 0s';

const storedStepSchema = z.object({
  step_name: z.string(),
  operation: z.string().optional(),
  status: z.string(),
  started_at: z.number().nullable().optional(),
  completed_at: z.number().nullable().optional(),
  error: z.string().nullable().optional(),
  result: z.unknown(),
});

const storedPlanSchema = z.object({ plan_id: z.string(), steps: z.array(storedStepSchema) });

function provisionStep() {
  return {
    step_name: 'deploy_os',
    operation: 'Deploy OS',
    status: 'complete',
    started_at: 1,
    completed_at: 2,
    error: null,
    result: null,
  };
}

function runningPhoneHomeStep() {
  return {
    step_name: 'phone_home',
    operation: PHONE_HOME_OPERATION,
    status: 'running',
    started_at: 100,
    completed_at: null,
    error: null,
    result: { deadline_at_ms: 1_900_000, budget_ms: BUDGET_MS },
  };
}

function redisUrl(): string {
  return process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
}

async function probeRedis(): Promise<boolean> {
  const probe = new Redis(redisUrl(), {
    connectTimeout: 1_000,
    retryStrategy: () => null,
    maxRetriesPerRequest: 0,
    lazyConnect: true,
  });
  probe.on('error', () => {});
  try {
    await probe.connect();
    return (await probe.ping()) === 'PONG';
  } catch {
    return false;
  } finally {
    probe.disconnect();
  }
}

describe('QualifyOrchestrationService plan-step script', () => {
  const keys: string[] = [];
  let redis: Redis | undefined;

  beforeAll(async () => {
    if (!(await probeRedis())) return;
    redis = new Redis(redisUrl(), { maxRetriesPerRequest: 0 });
    redis.on('error', () => {});
  });

  function requireRedis(skip: (reason?: string) => void): Redis {
    if (!redis) {
      skip('Redis is not available');
      throw new Error('unreachable');
    }
    return redis;
  }

  afterEach(async () => {
    vi.useRealTimers();
    if (!redis || keys.length === 0) return;
    await redis.del(...keys);
    keys.length = 0;
  });

  afterAll(() => {
    redis?.disconnect();
  });

  async function planCase(client: Redis) {
    const zoneId = `qualify-plan-step-spec-${randomUUID()}`;
    const planId = randomUUID();
    const key = REDIS_KEYS.sagaPlanById(zoneId, planId);
    keys.push(key);

    const device = {
      id: DEVICE_ID,
      zoneId,
      lastJobId: planId,
      server: { lifecycleStatus: ServerLifecycleStatus.PROVISIONING },
    };
    const module = await Test.createTestingModule({
      providers: [
        QualifyOrchestrationService,
        { provide: PrismaClient, useValue: { device: { findUnique: vi.fn().mockResolvedValue(device) } } },
        {
          provide: ZctrlDeprovisionService,
          useValue: { deprovisionDevice: vi.fn().mockResolvedValue({ success: true }) },
        },
        { provide: ZctrlCommissioningService, useValue: { enqueueQualifyProvision: vi.fn() } },
        {
          provide: LifecyclePreparationService,
          useValue: { prepareForDeprovision: vi.fn().mockResolvedValue(undefined) },
        },
        { provide: SanitizationReportService, useValue: { persistPending: vi.fn().mockResolvedValue(undefined) } },
        { provide: DeviceRecordPublisher, useValue: { republishBestEffort: vi.fn().mockResolvedValue(undefined) } },
        { provide: ConfigService, useValue: { get: vi.fn().mockReturnValue(undefined) } },
        { provide: REDIS_CLIENT, useValue: client },
        { provide: DeviceTelemetrySync, useValue: createDeviceTelemetrySyncMock() },
        {
          provide: `LoggerService${QualifyOrchestrationService.name}`,
          useValue: {
            log: vi.fn(),
            warn: vi.fn(),
            error: vi.fn(),
            debug: vi.fn(),
            verbose: vi.fn(),
            setContext: vi.fn().mockReturnThis(),
          },
        },
      ],
    }).compile();

    async function readSteps() {
      const raw = await client.get(key);
      return raw === null ? null : storedPlanSchema.parse(JSON.parse(raw)).steps;
    }

    return {
      service: module.get(QualifyOrchestrationService),
      planId,
      seed: (steps: Record<string, unknown>[]) => client.set(key, JSON.stringify({ plan_id: planId, steps })),
      readSteps,
      phoneHomeStep: async () => (await readSteps())?.find((step) => step.step_name === 'phone_home'),
      exists: () => client.exists(key),
    };
  }

  it('appends a running phone_home step with its deadline to a plan that has none', async ({ skip }) => {
    const client = requireRedis(skip);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const plan = await planCase(client);
    await plan.seed([provisionStep()]);

    await plan.service.setPhoneHomeRunning(DEVICE_ID, plan.planId);

    expect(await plan.readSteps()).toEqual([
      provisionStep(),
      {
        step_name: 'phone_home',
        operation: PHONE_HOME_OPERATION,
        status: 'running',
        started_at: NOW.getTime() / 1000,
        completed_at: null,
        error: null,
        result: { deadline_at_ms: NOW.getTime() + BUDGET_MS, budget_ms: BUDGET_MS },
      },
    ]);
  });

  it('fails a running phone_home step and refuses to fail one the phone-home completed', async ({ skip }) => {
    const client = requireRedis(skip);
    const plan = await planCase(client);
    await plan.seed([provisionStep(), runningPhoneHomeStep()]);

    await expect(plan.service.setPhoneHomeFailed(DEVICE_ID, plan.planId, REASON)).resolves.toBe(true);
    expect(await plan.phoneHomeStep()).toMatchObject({ status: 'failed', error: REASON });

    await plan.seed([provisionStep(), runningPhoneHomeStep()]);
    await plan.service.handleDeviceProvisioned(DEVICE_ID);

    await expect(plan.service.setPhoneHomeFailed(DEVICE_ID, plan.planId, REASON)).resolves.toBe(false);
    expect(await plan.phoneHomeStep()).toMatchObject({ status: 'complete', error: null });
  });

  it('keeps the phone_home step the phone-home completed before the provision result', async ({ skip }) => {
    const client = requireRedis(skip);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const plan = await planCase(client);
    await plan.seed([provisionStep()]);
    await plan.service.handleDeviceProvisioned(DEVICE_ID);
    const completed = await plan.phoneHomeStep();

    vi.setSystemTime(NOW.getTime() + 1_000);
    await expect(plan.service.setPhoneHomeRunning(DEVICE_ID, plan.planId)).resolves.toBe(false);

    expect(completed).toMatchObject({ status: 'complete', result: null, completed_at: NOW.getTime() / 1000 });
    expect(await plan.phoneHomeStep()).toEqual(completed);
  });

  it('keeps the first deadline when the provision result is redelivered', async ({ skip }) => {
    const client = requireRedis(skip);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const plan = await planCase(client);
    await plan.seed([provisionStep()]);
    await expect(plan.service.setPhoneHomeRunning(DEVICE_ID, plan.planId)).resolves.toBe(true);
    const first = await plan.phoneHomeStep();

    vi.setSystemTime(NOW.getTime() + 60_000);
    await expect(plan.service.setPhoneHomeRunning(DEVICE_ID, plan.planId)).resolves.toBe(false);

    expect(first?.result).toEqual({ deadline_at_ms: NOW.getTime() + BUDGET_MS, budget_ms: BUDGET_MS });
    expect(await plan.phoneHomeStep()).toEqual(first);
  });

  it('writes nothing when the plan is gone', async ({ skip }) => {
    const client = requireRedis(skip);
    const plan = await planCase(client);

    await plan.service.setPhoneHomeRunning(DEVICE_ID, plan.planId);
    await expect(plan.service.setPhoneHomeFailed(DEVICE_ID, plan.planId, REASON)).resolves.toBe(true);

    expect(await plan.exists()).toBe(0);
  });
});
