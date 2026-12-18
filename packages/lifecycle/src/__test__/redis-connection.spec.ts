import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  closeRedisClient,
  createRedisConnectionConfig,
  createRedisTransportConnectionConfig,
  normalizeRedisUrl,
  shouldUseRedisTls,
} from '../redis-connection';

describe('createRedisTransportConnectionConfig', () => {
  it('omits db when the URL has no path segment', () => {
    const config = createRedisTransportConnectionConfig({ redisUrl: 'redis://localhost:6379' });
    expect(config.db).toBeUndefined();
    expect(config.host).toBe('localhost');
    expect(config.port).toBe(6379);
    expect(config.maxRetriesPerRequest).toBeNull();
  });

  it('probes idle sockets so a dropped connection is found before a queue command waits on it', () => {
    const config = createRedisTransportConnectionConfig({ redisUrl: 'redis://localhost:6379' });
    expect(config.keepAlive).toBeGreaterThan(0);
    expect(config.keepAlive).toBeLessThanOrEqual(60_000);
  });

  it('replaces a socket whose reply is overdue, without cutting a worker that is blocked for its normal 10s', () => {
    const config = createRedisTransportConnectionConfig({ redisUrl: 'redis://localhost:6379' });
    expect(config.socketTimeout).toBeGreaterThan(10_000);
    expect(config.socketTimeout).toBeLessThan(30_000);
  });

  it('parses the logical db index from the URL path', () => {
    const config = createRedisTransportConnectionConfig({ redisUrl: 'redis://localhost:6379/1' });
    expect(config.db).toBe(1);
  });

  it('parses credentials and db alongside tls', () => {
    const config = createRedisTransportConnectionConfig({ redisUrl: 'rediss://user:pass@redis.example.com:6380/3' });
    expect(config).toMatchObject({
      host: 'redis.example.com',
      port: 6380,
      username: 'user',
      password: 'pass',
      db: 3,
      tls: { rejectUnauthorized: true },
    });
  });

  it('omits tls for redis:// URLs', () => {
    const config = createRedisTransportConnectionConfig({ redisUrl: 'redis://localhost:6379' });
    expect(config.tls).toBeUndefined();
  });

  it('loads the CA cert from the file path and carries rejectUnauthorized into tls options', () => {
    const caPath = join(mkdtempSync(join(tmpdir(), 'redis-ca-')), 'ca.pem');
    writeFileSync(caPath, 'PEM');
    const config = createRedisTransportConnectionConfig({
      redisUrl: 'rediss://user:pass@redis.example.com:6380',
      redisCaCert: caPath,
      nodeTlsRejectUnauthorized: '0',
    });
    expect(config.tls).toEqual({ ca: 'PEM', rejectUnauthorized: false });
  });

  it('omits ca when no CA cert path is set', () => {
    const config = createRedisTransportConnectionConfig({
      redisUrl: 'rediss://user:pass@redis.example.com:6380',
    });
    expect(config.tls).toEqual({ rejectUnauthorized: true });
  });
});

describe('transport options golden', () => {
  const caPath = join(mkdtempSync(join(tmpdir(), 'redis-golden-ca-')), 'ca.pem');
  writeFileSync(caPath, 'PEM');
  const transport = { maxRetriesPerRequest: null, keepAlive: 30_000, socketTimeout: 15_000 };

  it('keeps the exact option object for each connection shape', () => {
    expect(createRedisTransportConnectionConfig({})).toEqual({ host: 'localhost', port: 6379, ...transport });
    expect(createRedisTransportConnectionConfig({ redisUrl: 'redis://redis.internal' })).toEqual({
      host: 'redis.internal',
      port: 6379,
      ...transport,
    });
    expect(createRedisTransportConnectionConfig({ redisUrl: 'redis://user:p%40ss@redis.internal:6380/2' })).toEqual({
      host: 'redis.internal',
      port: 6380,
      username: 'user',
      password: 'p@ss',
      db: 2,
      ...transport,
    });
    expect(createRedisTransportConnectionConfig({ redisUrl: 'redis://:secret@redis.internal:6379' })).toEqual({
      host: 'redis.internal',
      port: 6379,
      username: 'default',
      password: 'secret',
      ...transport,
    });
    expect(createRedisTransportConnectionConfig({ redisUrl: 'redis://redis.internal:6379/0' })).toEqual({
      host: 'redis.internal',
      port: 6379,
      db: 0,
      ...transport,
    });
    expect(createRedisTransportConnectionConfig({ redisUrl: 'rediss://redis.internal:6380' })).toEqual({
      host: 'redis.internal',
      port: 6380,
      tls: { rejectUnauthorized: true },
      ...transport,
    });
    expect(
      createRedisTransportConnectionConfig({
        redisUrl: 'https://redis.internal:6380',
        nodeTlsRejectUnauthorized: '0',
      }),
    ).toEqual({
      host: 'redis.internal',
      port: 6380,
      tls: { rejectUnauthorized: false },
      ...transport,
    });
    expect(
      createRedisTransportConnectionConfig({ redisUrl: 'rediss://u:p@redis.internal:6380/5', redisCaCert: caPath }),
    ).toEqual({
      host: 'redis.internal',
      port: 6380,
      username: 'u',
      password: 'p',
      db: 5,
      tls: { ca: 'PEM', rejectUnauthorized: true },
      ...transport,
    });
  });

  it('ignores a CA file for a plain redis URL', () => {
    expect(createRedisTransportConnectionConfig({ redisUrl: 'redis://redis.internal', redisCaCert: caPath })).toEqual({
      host: 'redis.internal',
      port: 6379,
      ...transport,
    });
  });
});

describe('url helpers', () => {
  it('rewrites https to rediss and leaves other URLs alone', () => {
    expect(normalizeRedisUrl('https://redis.internal:6380')).toBe('rediss://redis.internal:6380');
    expect(normalizeRedisUrl('redis://redis.internal')).toBe('redis://redis.internal');
    expect(normalizeRedisUrl('not a url')).toBe('not a url');
  });

  it('uses tls for https and rediss only', () => {
    expect(shouldUseRedisTls('https://redis.internal')).toBe(true);
    expect(shouldUseRedisTls('rediss://redis.internal')).toBe(true);
    expect(shouldUseRedisTls('redis://redis.internal')).toBe(false);
    expect(shouldUseRedisTls('not a url')).toBe(false);
  });

  it('builds the url config the subscribers and cache storage use', () => {
    expect(createRedisConnectionConfig({})).toBeUndefined();
    expect(createRedisConnectionConfig({ redisUrl: 'redis://redis.internal:6379' })).toEqual({
      url: 'redis://redis.internal:6379',
    });
    expect(createRedisConnectionConfig({ redisUrl: 'https://redis.internal:6380', nodeTlsRejectUnauthorized: '0' })).toEqual({
      url: 'rediss://redis.internal:6380',
      tls: { rejectUnauthorized: false },
    });
  });
});

describe('closeRedisClient', () => {
  function fake(status: string, quitRejects = false) {
    return {
      status,
      quit: vi.fn(async () => {
        if (quitRejects) throw new Error('connection is closed');
        return 'OK';
      }),
      disconnect: vi.fn(),
    };
  }

  it('disconnects a client that never connected', async () => {
    const redis = fake('wait');
    await closeRedisClient(redis);
    expect(redis.disconnect).toHaveBeenCalledTimes(1);
    expect(redis.quit).not.toHaveBeenCalled();
  });

  it('quits a connected client', async () => {
    const redis = fake('ready');
    await closeRedisClient(redis);
    expect(redis.quit).toHaveBeenCalledTimes(1);
    expect(redis.disconnect).not.toHaveBeenCalled();
  });

  it('disconnects when quit fails', async () => {
    const redis = fake('ready', true);
    await closeRedisClient(redis);
    expect(redis.disconnect).toHaveBeenCalledTimes(1);
  });

  it('leaves an ended client alone', async () => {
    const redis = fake('end');
    await closeRedisClient(redis);
    expect(redis.quit).not.toHaveBeenCalled();
    expect(redis.disconnect).not.toHaveBeenCalled();
  });
});
