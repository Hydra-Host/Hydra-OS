// Proves SagaFrameworkModule gives each saga service a Nest logger named after its class when options.logger is unset,
// through the inline options and through the injection tokens that the app uses.
// The Nest static logger is replaced by a recorder after compile, so each row is [method, message, context].
import { ConsoleLogger, type DynamicModule, Logger, type LoggerService, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it } from 'vitest';

import { NotificationDeliveryError, NotificationsService, type ResultsQueueProducer } from '../notifications.service';
import { PlanManagerService, type RedisLike } from '../plan-manager.service';
import { SagaFrameworkModule, type SagaFrameworkModuleOptions } from '../saga-framework.module';
import { SagaRunnerService } from '../saga-runner.service';
import type { SagaSteps } from '../saga.types';
import { JobStatus } from '../state.types';
import { silentLogger } from './saga-harness';

const sink: unknown[][] = [];
const recordingService: LoggerService = {
  log: (message: unknown, ...params: unknown[]) => void sink.push(['log', message, ...params]),
  warn: (message: unknown, ...params: unknown[]) => void sink.push(['warn', message, ...params]),
  error: (message: unknown, ...params: unknown[]) => void sink.push(['error', message, ...params]),
};

const REDIS = Symbol('REDIS');
const PRODUCER = Symbol('PRODUCER');

@Module({})
class TokenSourceModule {}

function memoryRedis(seed: Record<string, string> = {}): RedisLike {
  const store = new Map(Object.entries(seed));
  return {
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => void store.set(key, value),
    setIfUnchanged: async (key, expected, value) => {
      if ((store.get(key) ?? null) !== expected) return false;
      store.set(key, value);
      return true;
    },
    scan: async () => [...store.keys()],
  };
}

function producer(accept: boolean): ResultsQueueProducer {
  return { enqueueResult: async () => accept, enqueueJobCompleted: async () => accept };
}

interface SagaServices {
  planManager: PlanManagerService;
  notifications: NotificationsService;
  runner: SagaRunnerService;
}

type Wiring = (
  redis: RedisLike,
  resultsQueueProducer: ResultsQueueProducer,
  logger?: typeof silentLogger,
) => Promise<SagaServices>;

async function compile(
  options: Omit<SagaFrameworkModuleOptions, 'planManagerConfig'>,
  imports: DynamicModule[] = [],
): Promise<SagaServices> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ...imports,
      SagaFrameworkModule.forRoot({
        planManagerConfig: { redisKeyPrefix: 't', defaultJobTtlSeconds: 60 },
        ...options,
      }),
    ],
  }).compile();
  sink.length = 0;
  Logger.overrideLogger(recordingService);
  return {
    planManager: moduleRef.get(PlanManagerService),
    notifications: moduleRef.get(NotificationsService),
    runner: moduleRef.get(SagaRunnerService),
  };
}

const inlineOptions: Wiring = (redis, resultsQueueProducer, logger) =>
  compile({ redis, resultsQueueProducer, logger });

const injectionTokens: Wiring = (redis, resultsQueueProducer, logger) =>
  compile({ redisToken: REDIS, resultsQueueProducerToken: PRODUCER, logger }, [
    {
      module: TokenSourceModule,
      global: true,
      providers: [
        { provide: REDIS, useValue: redis },
        { provide: PRODUCER, useValue: resultsQueueProducer },
      ],
      exports: [REDIS, PRODUCER],
    },
  ]);

const probeSaga: SagaSteps = { name: 'probe', steps: [{ name: 'only', execute: async () => ({}) }] };

async function rejectNotification(notifications: NotificationsService): Promise<void> {
  await expect(
    notifications.notifyStepTransition({
      planId: 'plan-1',
      stepName: 'only',
      status: JobStatus.RUNNING,
      deviceId: 7,
      metadata: { saga_name: 'probe' },
    }),
  ).rejects.toBeInstanceOf(NotificationDeliveryError);
}

async function runProbe({ planManager, runner }: SagaServices): Promise<void> {
  await planManager.createPlanFromSaga({
    planId: 'plan-1',
    deviceId: 7,
    jobClass: 'probe',
    sagaDef: probeSaga,
    metadata: { saga_name: 'probe' },
  });
  await runner.execute(probeSaga, { planId: 'plan-1', payload: {} });
}

afterEach(() => {
  Logger.overrideLogger(new ConsoleLogger());
});

describe.each([
  ['inline options', inlineOptions],
  ['injection tokens', injectionTokens],
])('SagaFrameworkModule loggers built from %s', (_, wire) => {
  it('logs NotificationsService warnings under its class name', async () => {
    const { notifications } = await wire(memoryRedis(), producer(false));

    await rejectNotification(notifications);

    expect(sink).toEqual([
      ['warn', 'Results queue rejected notification for plan plan-1 step only', 'NotificationsService'],
    ]);
  });

  it('logs PlanManagerService warnings under its class name', async () => {
    const { planManager } = await wire(memoryRedis({ 't:plan:bad': '{not json' }), producer(true));

    await planManager.getPlan('bad');

    expect(sink).toEqual([
      ['warn', expect.stringContaining('Failed to decode lifecycle plan bad from Redis'), 'PlanManagerService'],
    ]);
  });

  it('logs SagaRunnerService progress under its class name', async () => {
    const services = await wire(memoryRedis(), producer(true));

    await runProbe(services);

    expect(sink.filter((row) => row[2] === 'SagaRunnerService')).toEqual([
      ['log', "Saga 'probe' step 'only' completed", 'SagaRunnerService'],
      ['log', "Saga 'probe' completed for plan plan-1", 'SagaRunnerService'],
    ]);
  });

  it('uses options.logger in place of the Nest logger for every service', async () => {
    const failing = await wire(memoryRedis({ 't:plan:bad': '{not json' }), producer(false), silentLogger);
    await failing.planManager.getPlan('bad');
    await rejectNotification(failing.notifications);
    expect(sink).toEqual([]);

    await runProbe(await wire(memoryRedis(), producer(true), silentLogger));
    expect(sink).toEqual([]);
  });
});
