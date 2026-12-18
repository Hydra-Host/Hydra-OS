import { readFileSync } from 'node:fs';

export interface RedisTlsOptions {
  ca?: string;
  rejectUnauthorized: boolean;
}

export interface RedisEnvOptions {
  redisUrl?: string;
  redisCaCert?: string;
  nodeTlsRejectUnauthorized?: string;
}

export interface RedisConnectionConfig {
  url: string;
  tls?: RedisTlsOptions;
}

export interface RedisTransportConnectionConfig {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db?: number;
  tls?: RedisTlsOptions;
  maxRetriesPerRequest: null;
  keepAlive: number;
  socketTimeout: number;
}

/** The slice of an ioredis client that `closeRedisClient` needs, so this module never imports ioredis. */
export interface ClosableRedisClient {
  status: string;
  quit(): Promise<unknown>;
  disconnect(): void;
}

function parseRedisUrl(url: string): URL | null {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

export function normalizeRedisUrl(url: string): string {
  const parsedUrl = parseRedisUrl(url);
  if (!parsedUrl) return url;

  if (parsedUrl.protocol === 'https:') {
    return url.replace(/^https:/i, 'rediss:');
  }

  return url;
}

export function shouldUseRedisTls(url: string): boolean {
  const parsedUrl = parseRedisUrl(url);
  if (!parsedUrl) return false;

  return parsedUrl.protocol === 'https:' || parsedUrl.protocol === 'rediss:';
}

function getRedisTlsOptions({
  redisUrl,
  redisCaCert,
  nodeTlsRejectUnauthorized,
}: RedisEnvOptions): RedisTlsOptions | undefined {
  if (!redisUrl || !shouldUseRedisTls(redisUrl)) return undefined;

  return {
    ...(redisCaCert ? { ca: readFileSync(redisCaCert, 'utf8') } : {}),
    rejectUnauthorized: nodeTlsRejectUnauthorized !== '0',
  };
}

export function createRedisConnectionConfig({
  redisUrl,
  redisCaCert,
  nodeTlsRejectUnauthorized,
}: RedisEnvOptions): RedisConnectionConfig | undefined {
  if (!redisUrl) return undefined;

  const url = normalizeRedisUrl(redisUrl);
  const tls = getRedisTlsOptions({
    redisUrl,
    redisCaCert,
    nodeTlsRejectUnauthorized,
  });

  return { url, ...(tls ? { tls } : {}) };
}

// a command on a silently dropped socket waits out the kernel's ~16 minute retransmission timeout;
// probing an idle socket after 30s finds the drop before a command lands on it
const REDIS_KEEPALIVE_MS = 30_000;

// keepalive does not probe while a command is unacknowledged, so a reply this late replaces the socket;
// must stay above the 10s a healthy BullMQ worker blocks for
const REDIS_SOCKET_TIMEOUT_MS = 15_000;

export function createRedisTransportConnectionConfig({
  redisUrl,
  redisCaCert,
  nodeTlsRejectUnauthorized,
}: RedisEnvOptions): RedisTransportConnectionConfig {
  const url = normalizeRedisUrl(redisUrl ?? 'redis://localhost:6379');
  const parsedUrl = new URL(url);

  const hasPassword = parsedUrl.password.length > 0;
  const tls = getRedisTlsOptions({
    redisUrl,
    redisCaCert,
    nodeTlsRejectUnauthorized,
  });
  const dbSegment = parsedUrl.pathname.replace(/^\//, '');
  const db = dbSegment ? parseInt(dbSegment, 10) : NaN;

  return {
    host: parsedUrl.hostname,
    port: Number(parsedUrl.port || 6379),
    ...(hasPassword
      ? {
          username: decodeURIComponent(parsedUrl.username) || 'default',
          password: decodeURIComponent(parsedUrl.password),
        }
      : {}),
    ...(Number.isNaN(db) ? {} : { db }),
    ...(tls ? { tls } : {}),
    maxRetriesPerRequest: null,
    keepAlive: REDIS_KEEPALIVE_MS,
    socketTimeout: REDIS_SOCKET_TIMEOUT_MS,
  };
}

export async function closeRedisClient(redis: ClosableRedisClient): Promise<void> {
  if (redis.status === 'end') return;
  if (redis.status === 'wait') {
    redis.disconnect();
    return;
  }
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}
