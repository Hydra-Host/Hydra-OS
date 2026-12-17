// Container-level startup order: HTTP serves while zone crypto is pending; job workers start only after it activates.
// Setup: BullmqModule.forRoot on the Fastify adapter, mocked worker factories, crypto required through BROKKR_HUB_URL.
import { Controller, Get, Global, Module } from '@nestjs/common';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { Test } from '@nestjs/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { sleep } from '../../common/async/abortable.js';
import { ContextLogger } from '../../logger/logger.service.js';
import { KEY_SIZE } from '../../zone-crypto/auth-dh.types.js';
import { resetZoneCryptoConfigForTests } from '../../zone-crypto/zone-crypto.config.js';
import {
  ZoneCryptoService,
  clearActiveZoneCryptoSnapshot,
  type ZoneCryptoSnapshot,
} from '../../zone-crypto/zone-crypto.service.js';
import { getBullmqConfig } from '../bullmq.config.js';
import { BullmqModule } from '../bullmq.module.js';
import { JOB_NAME, ZoneCryptoNotLoadedError } from '../bullmq.types.js';
import type { ProcessableJob } from '../handlers.service.js';
import { InboundEnvelopeOpenerService } from '../inbound-envelope.service.js';
import { SagaCooldownClearerService } from '../saga-cooldown-clearer.service.js';

const factories = vi.hoisted(() => {
  const workerStartedAt: number[] = [];
  function makeIdleWorker() {
    workerStartedAt.push(performance.now());
    let resolveRun: (() => void) | null = null;
    const runPromise = new Promise<void>((resolve) => {
      resolveRun = resolve;
    });
    return {
      async run() {
        await runPromise;
      },
      async close() {
        if (resolveRun !== null) {
          resolveRun();
          resolveRun = null;
        }
      },
    };
  }
  function makeSweepQueue(name: string) {
    return {
      name,
      client: Promise.resolve({ zrangebyscore: async () => [], zscore: async () => null }),
      toKey: (type: string) => `${name}:${type}`,
      getJob: async () => undefined,
      close: async () => {},
    };
  }
  return {
    workerStartedAt,
    createLifecycleWorker: vi.fn(() => makeIdleWorker()),
    createCollectionWorker: vi.fn(() => makeIdleWorker()),
    createLifecycleSweepQueue: vi.fn(() => makeSweepQueue('lifecycle')),
    createCollectionSweepQueue: vi.fn(() => makeSweepQueue('collection')),
  };
});

vi.mock('../../composition/bullmq-factories', () => factories);

const ZONE_ID = '00000000-0000-4000-8000-000000000001';

const STUB_TOKENS = {
  sagaCache: Symbol('test:sagaCache'),
  sagaPlanManager: Symbol('test:sagaPlanManager'),
  sagaRunner: Symbol('test:sagaRunner'),
  collDispatcher: Symbol('test:collDispatcher'),
  collRegistry: Symbol('test:collRegistry'),
  collResults: Symbol('test:collResults'),
  collCache: Symbol('test:collCache'),
  cooldownCache: Symbol('test:cooldownCache'),
};

const logger = {
  info: vi.fn(async () => {}),
  error: vi.fn(async () => {}),
  warning: vi.fn(async () => {}),
  debug: vi.fn(async () => {}),
};

@Global()
@Module({
  providers: [
    ...Object.values(STUB_TOKENS).map((token) => ({ provide: token, useValue: {} })),
    { provide: ContextLogger, useValue: logger },
  ],
  exports: [...Object.values(STUB_TOKENS), ContextLogger],
})
class StubHandlerDepsModule {}

@Controller('startup-order-probe')
class ProbeController {
  @Get()
  probe(): { ok: true } {
    return { ok: true };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule {}

function sampleSnapshot(): ZoneCryptoSnapshot {
  return {
    zonePriv: Buffer.alloc(KEY_SIZE, 1),
    zctrlLocalRoot: Buffer.alloc(KEY_SIZE, 2),
    zonePub: Buffer.alloc(KEY_SIZE, 3),
    hubPub: Buffer.alloc(KEY_SIZE, 4),
    enrolledAt: 1_730_000_000_000,
  };
}

function plaintextJob(name: string, queueName: string, data: Record<string, unknown>): ProcessableJob<unknown> {
  return {
    id: 'job-1',
    name,
    data,
    queue: { name: queueName },
    scripts: { moveToDelayed: async () => {} },
  };
}

async function startApp(hubUrl: string): Promise<NestFastifyApplication> {
  vi.stubEnv('BROKKR_HUB_URL', hubUrl);
  resetZoneCryptoConfigForTests();
  const moduleRef = await Test.createTestingModule({
    imports: [
      StubHandlerDepsModule,
      ProbeModule,
      BullmqModule.forRoot({
        sagaHandlerCacheToken: STUB_TOKENS.sagaCache,
        sagaHandlerPlanManagerToken: STUB_TOKENS.sagaPlanManager,
        sagaHandlerRunnerToken: STUB_TOKENS.sagaRunner,
        sagaHandlerSagaProvider: { getSagaDef: () => null },
        sagaHandlerConfig: {
          bullmqQueueName: getBullmqConfig().bullmqQueueName,
          deviceLockTimeoutSeconds: 60,
          deviceLockRenewIntervalSeconds: 20,
        },
        collectionHandlerDispatcherToken: STUB_TOKENS.collDispatcher,
        collectionHandlerRegistryToken: STUB_TOKENS.collRegistry,
        collectionHandlerResultsToken: STUB_TOKENS.collResults,
        collectionHandlerCacheToken: STUB_TOKENS.collCache,
        collectionHandlerCooldown: { cooldownKey: (deviceId: string) => `cooldown:${deviceId}` },
        sagaCooldownClearerCacheToken: STUB_TOKENS.cooldownCache,
        inboundEnvelopeOpenerZoneIdProvider: { getZoneId: () => ZONE_ID },
      }),
    ],
  })
    .overrideProvider(SagaCooldownClearerService)
    .useValue({})
    .compile();
  const app = moduleRef.createNestApplication<NestFastifyApplication>(new FastifyAdapter());
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  return app;
}

describe('BullmqModule container startup order', () => {
  let app: NestFastifyApplication | null = null;

  afterEach(async () => {
    if (app !== null) await app.close();
    app = null;
    clearActiveZoneCryptoSnapshot();
    resetZoneCryptoConfigForTests();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    factories.workerStartedAt.length = 0;
  });

  it('boots the container and serves HTTP while zone crypto enrollment is pending', async () => {
    app = await startApp('https://hub.example.test');

    const res = await app.inject({ method: 'GET', url: '/startup-order-probe' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(app.get(ZoneCryptoService).get()).toBeNull();
    expect(factories.createLifecycleWorker).not.toHaveBeenCalled();
    expect(factories.createCollectionWorker).not.toHaveBeenCalled();
    expect(logger.warning).toHaveBeenCalledWith(expect.stringContaining('reason=zone_crypto_not_loaded'));
  });

  it('starts job workers only after zone crypto activates 200 ms after bootstrap', async () => {
    app = await startApp('https://hub.example.test');
    const zoneCrypto = app.get(ZoneCryptoService);
    const bootedAt = performance.now();
    let activatedAt = Number.POSITIVE_INFINITY;
    const activation = sleep(200).then(() => {
      activatedAt = performance.now();
      zoneCrypto.set(sampleSnapshot());
    });

    await sleep(150);
    expect(factories.createLifecycleWorker).not.toHaveBeenCalled();
    expect(factories.createCollectionWorker).not.toHaveBeenCalled();

    await activation;
    await vi.waitFor(() => {
      expect(factories.createLifecycleWorker).toHaveBeenCalledTimes(1);
      expect(factories.createCollectionWorker).toHaveBeenCalledTimes(1);
    });

    expect(activatedAt - bootedAt).toBeGreaterThanOrEqual(150);
    expect(factories.workerStartedAt).toHaveLength(2);
    for (const startedAt of factories.workerStartedAt) {
      expect(startedAt).toBeGreaterThanOrEqual(activatedAt);
    }
  });

  it('rejects hub and zone-controller-local plaintext jobs while zone crypto is pending', async () => {
    app = await startApp('https://hub.example.test');
    const opener = app.get(InboundEnvelopeOpenerService);
    const { bullmqQueueName, collectionQueueName } = getBullmqConfig();

    await expect(
      opener.open(plaintextJob(JOB_NAME.SAGA_RUN, bullmqQueueName, { plan_id: 'plan-1', saga_name: 'deprovision' })),
    ).rejects.toBeInstanceOf(ZoneCryptoNotLoadedError);
    await expect(
      opener.open(plaintextJob(JOB_NAME.COLLECTION_RUN, collectionQueueName, { __bridge_local: true })),
    ).rejects.toBeInstanceOf(ZoneCryptoNotLoadedError);
  });

  it('starts job workers at bootstrap when zone crypto enrollment is off', async () => {
    app = await startApp('');

    expect(factories.createLifecycleWorker).toHaveBeenCalledTimes(1);
    expect(factories.createCollectionWorker).toHaveBeenCalledTimes(1);
    expect(logger.warning).not.toHaveBeenCalledWith(expect.stringContaining('reason=zone_crypto_not_loaded'));
  });
});
