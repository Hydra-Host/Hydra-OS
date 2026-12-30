import { describe, expect, it, vi } from 'vitest';

import type { LoggerLike } from '../../../logger/logger.service';
import {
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

  it('logs a partitioner start failure and closes the creds lookup', async () => {
    const partitioner: TelegrafPartitionerLike = {
      start: vi.fn().mockRejectedValue(new Error('partitioner boom')),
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
    await service.onApplicationShutdown();

    expect(logger.error).toHaveBeenCalledWith('telegraf runtime startup failed: partitioner boom', {
      appClassName: 'telegraf-runtime',
      jobId: 'job-1',
    });
    expect(logger.debug).toHaveBeenCalledWith('telegraf runtime exit error during shutdown: partitioner boom', {
      appClassName: 'telegraf-runtime',
      jobId: 'job-1',
    });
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
