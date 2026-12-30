import {
  parsePluginSagaName,
  pluginSagaName,
  type PluginZoneControllerResultHandler,
  type PluginZoneControllerResults,
  type PluginZoneControllerSagaEnqueueRequest,
  type PluginZoneControllerSagaEnqueueResult,
  type PluginZoneControllerSagas,
} from '@hydrahost/plugin-sdk';
import { isRecord } from '@repo/utils';
import { beforeEach, describe, expect, it } from 'vitest';

import { UnknownSagaWorkflow } from '../../../../src/bullmq/bullmq.types';
import { DeviceLockUnavailable, type ProcessableJob } from '../../../../src/bullmq/handlers.service';
import type {
  SagaCooldownClearer,
  SagaHandlerCache,
  SagaHandlerConfig,
  SagaHandlerLogger,
} from '../../../../src/bullmq/saga.handler';
import { SagaJobHandler } from '../../../../src/bullmq/saga.handler';
import { pluginSagaLock } from '../../../../src/common/redis/redis-keys';
import { PrefixedZctrlPluginSagas } from '../../../../src/plugin-host/zctrl-plugin-sagas';
import {
  NotificationsService,
  type EventType,
  type ResultsQueueProducer,
} from '../../../../src/saga-framework/notifications.service';
import { PlanManagerService, type RedisLike } from '../../../../src/saga-framework/plan-manager.service';
import { SagaRegistryService } from '../../../../src/saga-framework/saga-registry';
import { SagaRunnerService } from '../../../../src/saga-framework/saga-runner.service';
import { JobStatus } from '../../../../src/saga-framework/state.types';
import {
  buildEchoSaga,
  ECHO_SAGA,
  EchoHubClient,
  echoPluginManifest,
  EchoSagaPayloadSchema,
} from '../__fixtures__/echo-plugin';

const PLUGIN_ID = echoPluginManifest.id;
const ZONE = '7d3c2f0e-0000-4000-8000-000000000001';
const DEVICE = 'device-under-test';

interface RecordedResult {
  planId: string;
  stepName: string;
  status: string;
  deviceId: unknown;
  eventType: EventType;
  actionType: string;
  result?: unknown;
  error?: string | null;
  attempt: number;
  metadata: Record<string, unknown>;
}

interface RecordedJobCompleted {
  planId: string;
  deviceId: unknown;
  sagaName: string;
  status: string;
  error?: string | null;
  metadata: Record<string, unknown>;
}

class InMemoryResultsProducer implements ResultsQueueProducer {
  readonly results: RecordedResult[] = [];
  readonly completions: RecordedJobCompleted[] = [];

  async enqueueResult(args: RecordedResult): Promise<boolean> {
    this.results.push({ ...args, metadata: { ...args.metadata } });
    return true;
  }

  async enqueueJobCompleted(args: RecordedJobCompleted): Promise<boolean> {
    this.completions.push({ ...args, metadata: { ...args.metadata } });
    return true;
  }
}

class RecordingLockCache implements SagaHandlerCache {
  readonly acquired: string[] = [];
  private readonly locks = new Map<string, string>();
  private counter = 0;

  async acquireLock(lockKey: string): Promise<string | null> {
    if (this.locks.has(lockKey)) return null;
    this.counter += 1;
    const token = `tok-${this.counter}`;
    this.locks.set(lockKey, token);
    this.acquired.push(lockKey);
    return token;
  }

  async releaseLock(lockKey: string, token: string): Promise<boolean> {
    if (this.locks.get(lockKey) !== token) return false;
    this.locks.delete(lockKey);
    return true;
  }

  async renewLockIfOwner(lockKey: string, expectedValue: string): Promise<boolean> {
    return this.locks.get(lockKey) === expectedValue;
  }

  hold(lockKey: string): void {
    this.locks.set(lockKey, 'held-by-another-plan');
  }

  isHeld(lockKey: string): boolean {
    return this.locks.has(lockKey);
  }
}

class RecordingCooldownClearer implements SagaCooldownClearer {
  readonly calls: Array<{ deviceId: string; jobId: string }> = [];
  async clearCooldownAndEnqueue(deviceId: string, jobId: string): Promise<void> {
    this.calls.push({ deviceId, jobId });
  }
}

class HubContractStandIn implements PluginZoneControllerSagas, PluginZoneControllerResults {
  readonly jobs: ProcessableJob<Record<string, unknown>>[] = [];
  private readonly handlers = new Map<string, PluginZoneControllerResultHandler>();
  private planCounter = 0;

  async enqueue(request: PluginZoneControllerSagaEnqueueRequest): Promise<PluginZoneControllerSagaEnqueueResult> {
    const sagaName = pluginSagaName(PLUGIN_ID, request.saga);
    this.planCounter += 1;
    const planId = `${PLUGIN_ID}-plan-${this.planCounter}`;
    const payload =
      request.lockKey === undefined ? { ...request.payload } : { ...request.payload, lock_key: request.lockKey };
    this.jobs.push({
      id: `${request.zoneId}-plugin-${PLUGIN_ID}-${request.saga}-${planId}`,
      name: 'saga.run',
      data: { plan_id: planId, saga_name: sagaName, payload, device_id: request.zoneId },
      queue: { name: 'lifecycle' },
      scripts: { moveToDelayed: async () => undefined },
    });
    return { sagaName, planId };
  }

  onResult(saga: string, handler: PluginZoneControllerResultHandler): () => void {
    const name = pluginSagaName(PLUGIN_ID, saga);
    this.handlers.set(name, handler);
    return () => this.handlers.delete(name);
  }

  async deliver(producer: InMemoryResultsProducer): Promise<void> {
    for (const entry of producer.results) {
      const handler = this.handlers.get(entry.actionType);
      const parsed = parsePluginSagaName(entry.actionType);
      if (handler === undefined || parsed === null) continue;
      await handler({
        kind: 'step',
        planId: entry.planId,
        zoneId: ZONE,
        saga: parsed.saga,
        stepName: entry.stepName,
        status: entry.status,
        eventType: entry.eventType,
        attempt: entry.attempt,
        result: isRecord(entry.result) ? entry.result : null,
        error: entry.error ?? null,
        metadata: entry.metadata,
      });
    }
  }
}

const silentLogger: SagaHandlerLogger = {
  debug: async () => {},
  info: async () => {},
  warning: async () => {},
  error: async () => {},
};

function inMemoryPlanRedis(): RedisLike {
  const store = new Map<string, string>();
  return {
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, value) {
      store.set(key, value);
      return 'OK';
    },
    async setIfUnchanged(key, expected, value) {
      if ((store.get(key) ?? null) !== expected) return false;
      store.set(key, value);
      return true;
    },
    async scan(pattern) {
      const prefix = pattern.slice(0, -1);
      return [...store.keys()].filter((key) => key.startsWith(prefix));
    },
  };
}

interface Harness {
  hub: HubContractStandIn;
  echo: EchoHubClient;
  handler: SagaJobHandler;
  cache: RecordingLockCache;
  planManager: PlanManagerService;
  producer: InMemoryResultsProducer;
  cooldownClearer: RecordingCooldownClearer;
  registry: SagaRegistryService;
}

function makeHarness(): Harness {
  const registry = new SagaRegistryService();
  new PrefixedZctrlPluginSagas({ registerSagaDef: (saga) => registry.register(saga) }, PLUGIN_ID).register(
    buildEchoSaga(),
    EchoSagaPayloadSchema,
  );

  const cache = new RecordingLockCache();
  const planManager = new PlanManagerService(
    { redisKeyPrefix: 'bridge:test', defaultJobTtlSeconds: 3600 },
    inMemoryPlanRedis(),
  );
  const producer = new InMemoryResultsProducer();
  const runner = new SagaRunnerService(planManager, new NotificationsService(producer));
  const config: SagaHandlerConfig = {
    bullmqQueueName: 'lifecycle',
    deviceLockTimeoutSeconds: 30,
    deviceLockRenewIntervalSeconds: 10,
  };
  const cooldownClearer = new RecordingCooldownClearer();
  const handler = new SagaJobHandler(cache, planManager, runner, registry, config, cooldownClearer, silentLogger);

  const hub = new HubContractStandIn();
  const echo = new EchoHubClient(hub, hub);

  return { hub, echo, handler, cache, planManager, producer, cooldownClearer, registry };
}

describe('integration/end_to_end: plugin saga hub-zctrl contract over an in-memory queue', () => {
  let harness: Harness;

  beforeEach(() => {
    harness = makeHarness();
  });

  it('registers the demo saga under the plugin namespace only', () => {
    expect(harness.registry.keys()).toEqual([`plugin:${PLUGIN_ID}:${ECHO_SAGA}`]);
  });

  it('runs a hub-enqueued plugin saga on the zone controller and hands the echo back to the plugin on the hub', async () => {
    const { planId } = await harness.echo.requestEcho(ZONE, DEVICE, 'ping from the hub');
    const [job] = harness.hub.jobs;

    const outcome = await harness.handler.handle(job);
    await harness.hub.deliver(harness.producer);

    expect(planId).toBe(job.data.plan_id);
    expect(outcome).toEqual({ plan_id: planId, status: JobStatus.COMPLETED });
    expect(harness.echo.echoFor(String(planId))).toEqual({ echo: { device_id: DEVICE, message: 'ping from the hub' } });

    const plan = await harness.planManager.getPlan(String(planId));
    expect(plan?.status).toBe(JobStatus.COMPLETED);
    expect(plan?.metadata.original_payload).toEqual({
      device_id: DEVICE,
      message: 'ping from the hub',
      lock_key: ZONE,
    });
  });

  it('publishes results under the namespaced saga name, echoed payload included', async () => {
    const { planId } = await harness.echo.requestEcho(ZONE, DEVICE, 'ping');

    await harness.handler.handle(harness.hub.jobs[0]);

    const sagaName = `plugin:${PLUGIN_ID}:${ECHO_SAGA}`;
    expect(harness.producer.results.every((entry) => entry.actionType === sagaName)).toBe(true);
    const echoStep = harness.producer.results.find(
      (entry) => entry.stepName === 'echo' && entry.status === JobStatus.COMPLETED,
    );
    expect(echoStep?.result).toEqual({ echo: { device_id: DEVICE, message: 'ping' } });
    expect(harness.producer.completions).toEqual([
      expect.objectContaining({ planId, sagaName, status: JobStatus.COMPLETED }),
    ]);
  });

  it('takes the per-zone plugin lock from lock_key, releases it, and leaves the named device cooldown alone', async () => {
    await harness.echo.requestEcho(ZONE, DEVICE, 'ping');

    await harness.handler.handle(harness.hub.jobs[0]);

    const lockKey = pluginSagaLock(PLUGIN_ID, ZONE);
    expect(harness.cache.acquired).toEqual([lockKey]);
    expect(harness.cache.isHeld(lockKey)).toBe(false);
    expect(harness.cooldownClearer.calls).toEqual([]);
  });

  it('waits for the zone lock when another plan of the same plugin holds it', async () => {
    harness.cache.hold(pluginSagaLock(PLUGIN_ID, ZONE));
    await harness.echo.requestEcho(ZONE, DEVICE, 'ping');

    await expect(harness.handler.handle(harness.hub.jobs[0])).rejects.toBeInstanceOf(DeviceLockUnavailable);
    expect(harness.producer.results).toEqual([]);
  });

  it('rejects a payload the plugin schema refuses before any plan is created', async () => {
    await harness.hub.enqueue({
      zoneId: ZONE,
      saga: ECHO_SAGA,
      payload: { device_id: DEVICE, message: '' },
      lockKey: ZONE,
    });
    const [job] = harness.hub.jobs;

    await expect(harness.handler.handle(job)).rejects.toThrow(/Invalid payload for saga 'plugin:echo-fixture:echo'/);
    expect(await harness.planManager.getPlan(String(job.data.plan_id))).toBeNull();
    expect(harness.producer.results).toEqual([]);
  });

  it('refuses a plugin saga this zone controller never registered with a terminal error', async () => {
    const job: ProcessableJob<Record<string, unknown>> = {
      id: 'unknown-1',
      name: 'saga.run',
      data: { plan_id: 'unknown-1', saga_name: `plugin:${PLUGIN_ID}:not_registered`, payload: {}, device_id: ZONE },
      queue: { name: 'lifecycle' },
      scripts: { moveToDelayed: async () => undefined },
    };

    await expect(harness.handler.handle(job)).rejects.toBeInstanceOf(UnknownSagaWorkflow);
    expect(await harness.planManager.getPlan('unknown-1')).toBeNull();
  });
});
