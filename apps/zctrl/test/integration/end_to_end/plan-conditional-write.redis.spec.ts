import { randomUUID } from 'node:crypto';

import Redis from 'ioredis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createIoredisDriverFactory } from '../../../src/common/redis/redis-client/ioredis-driver';
import { loadRedisConfig } from '../../../src/common/redis/redis-client/redis.config';
import { RedisService } from '../../../src/common/redis/redis.service';

vi.unmock('ioredis');

const testRedisUrl = process.env.BRIDGE_TEST_REDIS_URL ?? '';

describe.runIf(testRedisUrl !== '')('setIfUnchanged against real Redis', () => {
  const prefix = `cas-real-${randomUUID().replaceAll('-', '')}`;
  let redis: Redis;
  let service: RedisService;

  beforeAll(async () => {
    redis = new Redis(testRedisUrl);
    const config = {
      ...loadRedisConfig({ ...process.env, REDIS_URL: testRedisUrl, REDIS_ALLOW_PLAINTEXT: 'true' }),
      prefix,
    };
    service = new RedisService(config, createIoredisDriverFactory(config));
    await service.requireConnection(1, 0);
  });

  afterAll(async () => {
    for await (const keys of redis.scanStream({ match: `${prefix}:*`, count: 100 })) {
      if (keys.length > 0) await redis.del(...keys);
    }
    await service.close();
    redis.disconnect();
  });

  it('applies the value and the TTL when the stored value is the expected one', async () => {
    await redis.set(`${prefix}:equal`, 'before');

    expect(await service.setIfUnchanged('equal', 'before', 'after', 120)).toBe(true);

    expect(await redis.get(`${prefix}:equal`)).toBe('after');
    const ttl = await redis.ttl(`${prefix}:equal`);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(120);
  });

  it('writes the value with no expiry when the TTL is not positive', async () => {
    await redis.set(`${prefix}:nottl`, 'before', 'EX', 100);

    expect(await service.setIfUnchanged('nottl', 'before', 'after', 0)).toBe(true);

    expect(await redis.get(`${prefix}:nottl`)).toBe('after');
    expect(await redis.ttl(`${prefix}:nottl`)).toBe(-1);
  });

  it('refuses when the stored value changed and leaves it as it is', async () => {
    await redis.set(`${prefix}:changed`, 'newer');

    expect(await service.setIfUnchanged('changed', 'older', 'after', 120)).toBe(false);

    expect(await redis.get(`${prefix}:changed`)).toBe('newer');
    expect(await redis.ttl(`${prefix}:changed`)).toBe(-1);
  });

  it('refuses when the key is gone and a value was expected', async () => {
    expect(await service.setIfUnchanged('gone', 'before', 'after', 120)).toBe(false);

    expect(await redis.exists(`${prefix}:gone`)).toBe(0);
  });

  it('writes an absent key only when none was expected, and refuses once it appeared', async () => {
    expect(await service.setIfUnchanged('absent', null, 'first', 120)).toBe(true);
    expect(await redis.get(`${prefix}:absent`)).toBe('first');

    expect(await service.setIfUnchanged('absent', null, 'second', 120)).toBe(false);
    expect(await redis.get(`${prefix}:absent`)).toBe('first');
  });
});
