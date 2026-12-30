// Runs the session storage of Better Auth on an in-memory Redis that models expiry.
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createRedisStorage, type StorageRedis } from '../redis-storage';

type Reply = [Error | null, unknown];

const digest = (key: string): string => createHash('sha256').update(key).digest('hex');

function fakeRedis(exec?: () => Promise<Reply[] | null>) {
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const windowCalls: unknown[][] = [];
  const live = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAt !== null && entry.expiresAt <= Date.now()) store.delete(key);
    return store.get(key);
  };
  const redis: StorageRedis = {
    get: async (key) => live(key)?.value ?? null,
    getdel: async (key) => {
      const value = live(key)?.value ?? null;
      store.delete(key);
      return value;
    },
    set: async (key: string, value: string, _unit?: 'EX', seconds?: number) => {
      store.set(key, { value, expiresAt: seconds === undefined ? null : Date.now() + seconds * 1000 });
      return 'OK';
    },
    del: async (key) => (store.delete(key) ? 1 : 0),
    multi: () => {
      const steps: Array<() => Reply> = [];
      const transaction: ReturnType<StorageRedis['multi']> = {
        set: (...call) => {
          const [key, value, , seconds] = call;
          windowCalls.push(call);
          steps.push(() => {
            if (live(key)) return [null, null];
            store.set(key, { value: String(value), expiresAt: Date.now() + seconds * 1000 });
            return [null, 'OK'];
          });
          return transaction;
        },
        incr: (key) => {
          steps.push(() => {
            const entry = live(key) ?? { value: '0', expiresAt: null };
            const next = Number(entry.value) + 1;
            store.set(key, { ...entry, value: String(next) });
            return [null, next];
          });
          return transaction;
        },
        exec: exec ?? (async () => steps.map((step) => step())),
      };
      return transaction;
    },
  };
  return { redis, windowCalls, keyNames: () => Array.from(store.keys()) };
}

describe('createRedisStorage', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('get parses JSON, returns any other value as it is, and null for a missing key', async () => {
    const { redis } = fakeRedis();
    const storage = createRedisStorage(redis);
    await storage.set('json', '{"userId":"u1"}');
    await storage.set('raw', 'opaque-token');

    expect(await storage.get('json')).toEqual({ userId: 'u1' });
    expect(await storage.get('raw')).toBe('opaque-token');
    expect(await storage.get('absent')).toBeNull();
  });

  it('names no Redis key after the key it is given, so a listing of key names shows no session token', async () => {
    const { redis, keyNames } = fakeRedis();
    const storage = createRedisStorage(redis);
    const token = 'Zx81sessionTokenQ7';
    await storage.set(token, '{"userId":"u1"}', 60);
    await storage.set(`active-sessions-${token}`, '[]');
    await storage.increment(token, 60);

    expect(new Set(keyNames())).toEqual(new Set([token, `active-sessions-${token}`, `counter:${token}`].map(digest)));
    expect(await storage.get(token)).toEqual({ userId: 'u1' });
    await storage.delete(token);
    expect(await storage.get(token)).toBeNull();
    expect(keyNames()).toHaveLength(2);
  });

  it('set expires the value after the ttl only when one is given', async () => {
    const { redis } = fakeRedis();
    const storage = createRedisStorage(redis);
    await storage.set('short', 'a', 60);
    await storage.set('kept', 'b');
    vi.advanceTimersByTime(60_000);

    expect(await storage.get('short')).toBeNull();
    expect(await storage.get('kept')).toBe('b');
  });

  it('delete removes the key', async () => {
    const { redis } = fakeRedis();
    const storage = createRedisStorage(redis);
    await storage.set('gone', 'x');
    await storage.delete('gone');

    expect(await storage.get('gone')).toBeNull();
  });

  it('getAndDelete returns the parsed value once', async () => {
    const { redis } = fakeRedis();
    const storage = createRedisStorage(redis);
    await storage.set('verification:1', '{"value":"v"}');

    expect(await storage.getAndDelete('verification:1')).toEqual({ value: 'v' });
    expect(await storage.getAndDelete('verification:1')).toBeNull();
  });

  it('increment counts inside one window without extending it, then starts over', async () => {
    const { redis } = fakeRedis();
    const storage = createRedisStorage(redis);

    expect(await storage.increment('rate:u1', 60)).toBe(1);
    vi.advanceTimersByTime(59_000);
    expect(await storage.increment('rate:u1', 60)).toBe(2);
    vi.advanceTimersByTime(1_000);
    expect(await storage.increment('rate:u1', 60)).toBe(1);
  });

  it('increment starts the window in seconds, and only when none is open', async () => {
    const { redis, windowCalls } = fakeRedis();
    await createRedisStorage(redis).increment('rate:u1', 60);

    expect(windowCalls).toEqual([[digest('counter:rate:u1'), 0, 'EX', 60, 'NX']]);
  });

  it('increment ignores a value of another format under the plain key', async () => {
    const { redis } = fakeRedis();
    const storage = createRedisStorage(redis);
    await storage.set('rate:u1', '{"count":4}');

    expect(await storage.increment('rate:u1', 60)).toBe(1);
  });

  it.each<[string, Reply[] | null, string]>([
    ['the SET reply is an error', [[new Error('OOM'), null], [null, 1]], 'OOM'],
    ['the INCR reply is an error', [[null, 'OK'], [new Error('WRONGTYPE'), null]], 'WRONGTYPE'],
    ['the transaction aborts', null, 'Redis returned no counter value'],
  ])('increment throws when %s', async (_name, replies, message) => {
    const { redis } = fakeRedis(async () => replies);

    await expect(createRedisStorage(redis).increment('rate:u1', 60)).rejects.toThrow(message);
  });
});
