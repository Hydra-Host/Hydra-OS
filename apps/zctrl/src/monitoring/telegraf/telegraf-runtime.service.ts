import { Inject, Injectable, Optional, type OnApplicationBootstrap, type OnApplicationShutdown } from '@nestjs/common';

import { getErrorMessage } from '../../common/error-utils';
import type { LoggerLike } from '../../logger/logger.service';

export const TELEGRAF_PARTITIONER = Symbol('TELEGRAF_PARTITIONER');
export const TELEGRAF_CREDS_LOOKUP = Symbol('TELEGRAF_CREDS_LOOKUP');
export const TELEGRAF_RUNTIME_CONFIG = Symbol('TELEGRAF_RUNTIME_CONFIG');
export const TELEGRAF_RUNTIME_JOB_ID = Symbol('TELEGRAF_RUNTIME_JOB_ID');
export const TELEGRAF_RUNTIME_LOGGER = Symbol('TELEGRAF_RUNTIME_LOGGER');

const APP_CLASS_NAME = 'telegraf-runtime';

export interface TelegrafPartitionerLike {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface TelegrafBmcCredentialsLookupLike {
  close?(): Promise<void>;
}

// telegraf-manager renders owned.conf now; the zone controller only logs where it expects it
export interface TelegrafRuntimeConfig {
  outputPath: string;
}

@Injectable()
export class TelegrafRuntimeService implements OnApplicationBootstrap, OnApplicationShutdown {
  private readonly partitioner: TelegrafPartitionerLike;
  private readonly credsLookup: TelegrafBmcCredentialsLookupLike;
  private readonly config: TelegrafRuntimeConfig;
  private readonly jobId: string;
  private readonly logger: LoggerLike | null;

  private startPromise: Promise<void> | null = null;
  private lookupClosed = false;

  constructor(
    @Inject(TELEGRAF_PARTITIONER) partitioner: TelegrafPartitionerLike,
    @Inject(TELEGRAF_CREDS_LOOKUP) credsLookup: TelegrafBmcCredentialsLookupLike,
    @Inject(TELEGRAF_RUNTIME_CONFIG) config: TelegrafRuntimeConfig,
    @Optional() @Inject(TELEGRAF_RUNTIME_JOB_ID) jobId?: string,
    @Optional() @Inject(TELEGRAF_RUNTIME_LOGGER) logger?: LoggerLike,
  ) {
    this.partitioner = partitioner;
    this.credsLookup = credsLookup;
    this.config = config;
    this.jobId = jobId ?? '';
    this.logger = logger ?? null;
  }

  async onApplicationBootstrap(): Promise<void> {
    if (this.startPromise !== null) return;
    this.startPromise = this.runUntilExit();
    this.startPromise.catch((error: unknown) => {
      void this.logger?.error(`telegraf runtime startup failed: ${getErrorMessage(error)}`, {
        appClassName: APP_CLASS_NAME,
        jobId: this.jobId,
      });
    });
  }

  async onApplicationShutdown(): Promise<void> {
    try {
      await Promise.allSettled([this.partitioner.stop()]);
    } finally {
      await this.closeLookup();
    }
    if (this.startPromise !== null) {
      try {
        await this.startPromise;
      } catch (error) {
        void this.logger?.debug(`telegraf runtime exit error during shutdown: ${getErrorMessage(error)}`, {
          appClassName: APP_CLASS_NAME,
          jobId: this.jobId,
        });
      }
    }
  }

  private async runUntilExit(): Promise<void> {
    await this.logger?.info(`telegraf runtime starting; output=${String(this.config.outputPath)}`, {
      appClassName: APP_CLASS_NAME,
      jobId: this.jobId,
    });
    const partitionerStart = Promise.resolve().then(() => this.partitioner.start());
    try {
      await gatherAsyncio([partitionerStart]);
    } finally {
      await this.closeLookup();
    }
  }

  private async closeLookup(): Promise<void> {
    if (this.lookupClosed) return;
    this.lookupClosed = true;
    if (typeof this.credsLookup.close === 'function') {
      await this.credsLookup.close();
    }
  }
}

export async function gatherAsyncio<T>(promises: ReadonlyArray<Promise<T>>): Promise<T[]> {
  if (promises.length === 0) return [];
  for (const p of promises) {
    p.catch(() => undefined);
  }
  const firstRejection = new Promise<never>((_, reject) => {
    for (const p of promises) {
      p.then(
        () => undefined,
        (err: unknown) => reject(err),
      );
    }
  });
  return await Promise.race([Promise.all(promises), firstRejection]);
}

export function readTelegrafRuntimeConfigFromEnv(env: NodeJS.ProcessEnv = process.env): TelegrafRuntimeConfig {
  return { outputPath: env.TELEGRAF_OWNED_CONF_PATH ?? '/local/telegraf.d/owned.conf' };
}
