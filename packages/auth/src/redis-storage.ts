import { createHash } from 'node:crypto';

import type { SecondaryStorage } from './index.ts';

type RedisReply = [error: Error | null, result: unknown];

interface FixedWindowTransaction {
  set: (key: string, value: number, unit: 'EX', seconds: number, mode: 'NX') => FixedWindowTransaction;
  incr: (key: string) => FixedWindowTransaction;
  exec: () => Promise<RedisReply[] | null>;
}

export interface StorageRedis {
  get: (key: string) => Promise<string | null>;
  getdel: (key: string) => Promise<string | null>;
  set: {
    (key: string, value: string): Promise<unknown>;
    (key: string, value: string, unit: 'EX', seconds: number): Promise<unknown>;
  };
  del: (key: string) => Promise<unknown>;
  multi: () => FixedWindowTransaction;
}

const parseStored = (raw: string | null): unknown => {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
};

// Redis logins of the zone controllers can list key names, and a session's key is its token: name each key by its digest.
const keyName = (key: string): string => createHash('sha256').update(key).digest('hex');

export function createRedisStorage(redis: StorageRedis): SecondaryStorage {
  return {
    get: async (key) => parseStored(await redis.get(keyName(key))),
    getAndDelete: async (key) => parseStored(await redis.getdel(keyName(key))),
    increment: async (key, ttl) => {
      const counterKey = keyName(`counter:${key}`);
      const replies = await redis.multi().set(counterKey, 0, 'EX', ttl, 'NX').incr(counterKey).exec();
      const failed = replies?.find(([error]) => error !== null);
      if (failed) throw failed[0];
      const count = replies?.[1]?.[1];
      if (typeof count !== 'number') throw new Error('Redis returned no counter value');
      return count;
    },
    set: async (key, value, ttl) => {
      if (ttl !== undefined) await redis.set(keyName(key), value, 'EX', ttl);
      else await redis.set(keyName(key), value);
    },
    delete: async (key) => {
      await redis.del(keyName(key));
    },
  };
}
