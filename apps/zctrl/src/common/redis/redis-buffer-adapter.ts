import type { RedisPipeline, ResultPublisherRedis, ResultPubSub } from './result-pubsub.port';

import { buildBufferRedisDriver } from './redis-buffer-driver';

export const BUFFER_REDIS: unique symbol = Symbol('BUFFER_REDIS');

export interface BufferAwareDriverPipeline {
  set(key: string, value: string | Buffer, exSeconds: number): BufferAwareDriverPipeline;
  publish(channel: string, message: string): BufferAwareDriverPipeline;
  hset(key: string, fields: Record<string, string>): BufferAwareDriverPipeline;
  expire(key: string, seconds: number): BufferAwareDriverPipeline;
  rpush(key: string, value: string | Buffer): BufferAwareDriverPipeline;
  exec(): Promise<unknown[]>;
}

export interface BufferAwareRedisDriver {
  set(key: string, value: string | Buffer, exSeconds: number): Promise<unknown>;
  get(key: string): Promise<string | Buffer | null>;
  del(key: string): Promise<unknown>;
  scan(pattern: string): Promise<string[]>;
  hgetall(key: string): Promise<Record<string, string>>;
  pipeline(): BufferAwareDriverPipeline;
  subscribePubSub(): ResultPubSub;
  close(): Promise<void>;
}

export type BufferAwareRedisDriverFactory = () => BufferAwareRedisDriver;

export class RedisBufferAdapter implements ResultPublisherRedis {
  constructor(private readonly driver: BufferAwareRedisDriver) {}

  async set(key: string, value: string | Buffer, exSeconds: number): Promise<unknown> {
    return this.driver.set(key, value, exSeconds);
  }

  async get(key: string): Promise<string | Buffer | null> {
    return this.driver.get(key);
  }

  async del(key: string): Promise<unknown> {
    return this.driver.del(key);
  }

  async scan(pattern: string): Promise<string[]> {
    return this.driver.scan(pattern);
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    return this.driver.hgetall(key);
  }

  pipeline(): RedisPipeline {
    return this.driver.pipeline();
  }

  subscribePubSub(): ResultPubSub {
    return this.driver.subscribePubSub();
  }

  async close(): Promise<void> {
    await this.driver.close();
  }
}

export function buildBufferRedisAdapter(): RedisBufferAdapter {
  return new RedisBufferAdapter(buildBufferRedisDriver());
}
