import { describe, expect, it, vi } from 'vitest';

import type { LoggerLike } from '../../../logger/logger.service';
import {
  gatherAsyncio,
  readTelegrafRuntimeConfigFromEnv,
  TelegrafRuntimeService,
  type TelegrafBmcCredentialsLookupLike,
  type TelegrafPartitionerLike,
  type TelegrafRuntimeConfig,
} from '../telegraf-runtime.service';

function makeDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (v: T | PromiseLike<T>) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function defaultConfig(): TelegrafRuntimeConfig {
  return { outputPath: '/local/telegraf.d/owned.conf' };
}

describe('TelegrafRuntimeService', () => {
  it('logs start and runs the partitioner', async () => {
    const partStart = makeDeferred();
    const partitioner: TelegrafPartitionerLike = {
      start: vi.fn().mockImplementation(async () => {
        await partStart.promise;
      }),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const credsLookup: TelegrafBmcCredentialsLookupLike = {
      close: vi.fn().mockResolvedValue(undefined),
    };
    const logger: LoggerLike = {
      debug: vi.fn().mockResolvedValue(undefined),
      info: vi.fn().mockResolvedValue(undefined),
      warning: vi.fn().mockResolvedValue(undefined),
      error: vi.fn().mockResolvedValue(undefined),
    };
    const service = new TelegrafRuntimeService(partitioner, credsLookup, defaultConfig(), 'job-1', logger);

    await service.onApplicationBootstrap();
    await new Promise((r) => setImmediate(r));

    expect(logger.info).toHaveBeenCalledWith('telegraf runtime starting; output=/local/telegraf.d/owned.conf', {
      appClassName: 'telegraf-runtime',
      jobId: 'job-1',
    });
    expect(partitioner.start).toHaveBeenCalled();

    partStart.resolve();
    await service.onApplicationShutdown();

    expect(credsLookup.close).toHaveBeenCalledTimes(1);
  });

  it('closes creds lookup once on combined error+shutdown path', async () => {
    const partStart = makeDeferred();
    const partitioner: TelegrafPartitionerLike = {
      start: vi.fn().mockImplementation(async () => {
        await partStart.promise;
        throw new Error('partitioner boom');
      }),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const credsLookup: TelegrafBmcCredentialsLookupLike = {
      close: vi.fn().mockResolvedValue(undefined),
    };

    const service = new TelegrafRuntimeService(partitioner, credsLookup, defaultConfig());

    await service.onApplicationBootstrap();
    partStart.resolve();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    await service.onApplicationShutdown();

    expect(credsLookup.close).toHaveBeenCalledTimes(1);
  });

  it('tolerates a creds lookup without a close method', async () => {
    const partitioner: TelegrafPartitionerLike = {
      start: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    };
    const credsLookup: TelegrafBmcCredentialsLookupLike = {};

    const service = new TelegrafRuntimeService(partitioner, credsLookup, defaultConfig());

    await service.onApplicationBootstrap();
    await service.onApplicationShutdown();
  });
});

describe('gatherAsyncio', () => {
  it('returns all values when every promise resolves', async () => {
    expect(await gatherAsyncio([Promise.resolve(1), Promise.resolve(2)])).toEqual([1, 2]);
  });

  it('returns immediately on empty input', async () => {
    expect(await gatherAsyncio<number>([])).toEqual([]);
  });

  it('re-raises first rejection without waiting for siblings', async () => {
    const slowResolved = { value: false };
    const slow = new Promise<number>((resolve) =>
      setTimeout(() => {
        slowResolved.value = true;
        resolve(42);
      }, 50),
    );
    const fastFail = new Promise<number>((_, reject) => setTimeout(() => reject(new Error('fail fast')), 5));

    const t0 = Date.now();
    await expect(gatherAsyncio([slow, fastFail])).rejects.toThrow('fail fast');
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(40);
    expect(slowResolved.value).toBe(false);
  });
});

describe('readTelegrafRuntimeConfigFromEnv', () => {
  it('defaults the owned.conf path', () => {
    expect(readTelegrafRuntimeConfigFromEnv({})).toEqual({ outputPath: '/local/telegraf.d/owned.conf' });
  });

  it('reads the owned.conf path from env', () => {
    expect(readTelegrafRuntimeConfigFromEnv({ TELEGRAF_OWNED_CONF_PATH: '/tmp/owned.conf' }).outputPath).toBe(
      '/tmp/owned.conf',
    );
  });

  it('no longer fails boot on render knobs only telegraf-manager reads', () => {
    expect(() => readTelegrafRuntimeConfigFromEnv({ TELEGRAF_INTERVAL_SENSORS: '5m' })).not.toThrow();
  });
});
