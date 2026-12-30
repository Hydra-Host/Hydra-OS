import { Logger } from '@nestjs/common';
import { createRedisStorage, type SecondaryStorage } from '@repo/auth';
import Redis from 'ioredis';
import { createRedisConnectionConfig } from 'src/common/redis/redis.config';

export interface RedisSecondaryStorageHandle {
  storage: SecondaryStorage;
  close: () => Promise<void>;
}

export function createRedisSecondaryStorage(): RedisSecondaryStorageHandle | undefined {
  // E2E sets this (it writes session rows straight to Postgres, so the cache would serve a stale activeOrganizationId); prod-gated because a leaked flag would downgrade the rate-limit store to per-process memory.
  if (process.env.DISABLE_AUTH_SESSION_CACHE === 'true' && process.env.NODE_ENV !== 'production') {
    console.info('[auth] redis session cache disabled via DISABLE_AUTH_SESSION_CACHE');
    return undefined;
  }

  const redisConnectionConfig = createRedisConnectionConfig({
    redisUrl: process.env.REDIS_URL,
    redisCaCert: process.env.REDIS_CA_CERT,
    nodeTlsRejectUnauthorized: process.env.NODE_TLS_REJECT_UNAUTHORIZED,
  });

  if (!redisConnectionConfig) return undefined;

  const logger = new Logger('RedisSecondaryStorage');
  const redis = new Redis(
    redisConnectionConfig.url,
    redisConnectionConfig.tls ? { tls: redisConnectionConfig.tls } : {},
  );

  redis.on('error', (err) => logger.error('Redis session-cache connection error', err));

  return {
    storage: createRedisStorage(redis),
    close: async () => {
      await redis.quit();
    },
  };
}
