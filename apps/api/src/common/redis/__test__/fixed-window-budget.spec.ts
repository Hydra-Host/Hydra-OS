// Proves the shared fixed-window throttle never leaves a counter without a TTL and resets per window, against an
// in-memory fake with Redis SET NX EX / INCR / MULTI semantics; direct (non-atomic) incr/expire calls fail the test.
import type { Redis } from 'ioredis';
import { ThrottlerException } from 'src/common/errors/throttler.exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { consumeFixedWindowBudget, readFixedWindowCount, recordFixedWindowHit } from '../fixed-window-budget';

const KEY = 'test:budget:203.0.113.7';
const WINDOW = { key: KEY, windowSeconds: 60, logTag: 'test' };

type Entry = { value: number; expiresAt: number | null };
type Reply = [Error | null, unknown];

class FakeRedis {
  readonly store = new Map<string, Entry>();
  readonly directCalls: string[] = [];

  live(key: string): Entry | undefined {
    const entry = this.store.get(key);
    if (entry?.expiresAt != null && entry.expiresAt <= Date.now()) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  async ttl(key: string): Promise<number> {
    const entry = this.live(key);
    if (!entry) return -2;
    return entry.expiresAt === null ? -1 : Math.ceil((entry.expiresAt - Date.now()) / 1000);
  }

  async get(key: string): Promise<string | null> {
    const entry = this.live(key);
    return entry ? String(entry.value) : null;
  }

  multi() {
    const ops: (() => Reply)[] = [];
    const chain = {
      set: (key: string, value: number, mode: string, seconds: number, condition: string) => {
        ops.push(() => {
          if (mode !== 'EX' || condition !== 'NX') return [new Error('unexpected SET flags'), null];
          if (this.live(key)) return [null, null];
          this.store.set(key, { value, expiresAt: Date.now() + seconds * 1000 });
          return [null, 'OK'];
        });
        return chain;
      },
      incr: (key: string) => {
        ops.push(() => {
          const entry = this.live(key) ?? { value: 0, expiresAt: null };
          entry.value += 1;
          this.store.set(key, entry);
          return [null, entry.value];
        });
        return chain;
      },
      exec: async () => ops.map((op) => op()),
    };
    return chain;
  }

  asClient(): Redis {
    return new Proxy(this, {
      get: (target, prop, receiver) => {
        if (prop === 'incr' || prop === 'expire') target.directCalls.push(prop);
        return Reflect.get(target, prop, receiver);
      },
    }) as unknown as Redis;
  }
}

function failingRedis(exec: () => Promise<Reply[] | null>, get?: () => Promise<string | null>): Redis {
  const chain = { set: () => chain, incr: () => chain, exec };
  return { multi: () => chain, get: get ?? (async () => null) } as unknown as Redis;
}

describe('fixed-window budget', () => {
  let fake: FakeRedis;
  let redis: Redis;
  let logger: { warn: ReturnType<typeof vi.fn>; log: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-30T00:00:00Z'));
    fake = new FakeRedis();
    redis = fake.asClient();
    logger = { warn: vi.fn(), log: vi.fn() };
  });

  afterEach(() => {
    expect(fake.directCalls).toEqual([]);
    vi.useRealTimers();
  });

  it('never leaves a counter without a TTL', async () => {
    await expect(recordFixedWindowHit(redis, logger as never, WINDOW)).resolves.toBe(1);
    expect(fake.store.get(KEY)?.expiresAt).toBe(Date.now() + 60_000);

    await expect(recordFixedWindowHit(redis, logger as never, WINDOW)).resolves.toBe(2);
    expect(fake.store.get(KEY)?.expiresAt).not.toBeNull();
  });

  it('adds up hits inside the window without extending it, then starts over', async () => {
    const windowEnd = Date.now() + 60_000;
    await recordFixedWindowHit(redis, logger as never, WINDOW);
    vi.advanceTimersByTime(59_000);
    await expect(recordFixedWindowHit(redis, logger as never, WINDOW)).resolves.toBe(2);
    expect(fake.store.get(KEY)?.expiresAt).toBe(windowEnd);
    await expect(readFixedWindowCount(redis, logger as never, WINDOW)).resolves.toBe(2);

    vi.advanceTimersByTime(1_000);
    await expect(readFixedWindowCount(redis, logger as never, WINDOW)).resolves.toBe(0);
    await expect(recordFixedWindowHit(redis, logger as never, WINDOW)).resolves.toBe(1);
  });

  it('allows up to max and throttles the hit past it', async () => {
    const budget = { ...WINDOW, max: 3 };
    for (let i = 0; i < 3; i += 1) {
      await expect(consumeFixedWindowBudget(redis, logger as never, budget)).resolves.toBe(true);
    }
    await expect(consumeFixedWindowBudget(redis, logger as never, budget)).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('names the limit, the window and the time left on the refusal', async () => {
    const budget = { ...WINDOW, max: 3 };
    for (let i = 0; i < 3; i += 1) await consumeFixedWindowBudget(redis, logger as never, budget);
    vi.advanceTimersByTime(20_000);

    const refusal = await consumeFixedWindowBudget(redis, logger as never, budget).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ThrottlerException);
    expect(refusal instanceof ThrottlerException && refusal.details).toEqual({
      limit: 3,
      windowSeconds: 60,
      retryAfterSeconds: 40,
      firstRefusal: true,
    });
  });

  it('marks only the first refused hit of a window as the first refusal', async () => {
    const budget = { ...WINDOW, max: 2 };
    for (let i = 0; i < 2; i += 1) await consumeFixedWindowBudget(redis, logger as never, budget);

    const firstRefusals: unknown[] = [];
    for (let i = 0; i < 3; i += 1) {
      const refusal = await consumeFixedWindowBudget(redis, logger as never, budget).catch((error: unknown) => error);
      firstRefusals.push(refusal instanceof ThrottlerException ? refusal.details?.firstRefusal : 'not refused');
    }
    expect(firstRefusals).toEqual([true, false, false]);

    vi.advanceTimersByTime(60_000);
    for (let i = 0; i < 2; i += 1) await consumeFixedWindowBudget(redis, logger as never, budget);
    const next = await consumeFixedWindowBudget(redis, logger as never, budget).catch((error: unknown) => error);
    expect(next instanceof ThrottlerException && next.details?.firstRefusal).toBe(true);
  });

  it.each([
    ['the TTL read rejects', () => Promise.reject(new Error('ECONNREFUSED')), 'test throttle ttl read failed'],
    ['the key has no TTL', () => Promise.resolve(-1), null],
  ])('falls back to the whole window when %s', async (_label, ttl, warning) => {
    const budget = { ...WINDOW, max: 1 };
    const base = fake.asClient();
    const guarded = new Proxy(base, {
      get: (target, prop, receiver) => (prop === 'ttl' ? ttl : Reflect.get(target, prop, receiver)),
    });
    await consumeFixedWindowBudget(guarded, logger as never, budget);

    const refusal = await consumeFixedWindowBudget(guarded, logger as never, budget).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ThrottlerException);
    expect(refusal instanceof ThrottlerException && refusal.details?.retryAfterSeconds).toBe(60);
    if (warning) expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(warning));
    else expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ['the key is gone', () => Promise.resolve(-2)],
    ['the TTL is zero', () => Promise.resolve(0)],
  ])('asks the caller to retry after one second when %s', async (_label, ttl) => {
    const budget = { ...WINDOW, max: 1 };
    const guarded = new Proxy(fake.asClient(), {
      get: (target, prop, receiver) => (prop === 'ttl' ? ttl : Reflect.get(target, prop, receiver)),
    });
    await consumeFixedWindowBudget(guarded, logger as never, budget);

    const refusal = await consumeFixedWindowBudget(guarded, logger as never, budget).catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ThrottlerException);
    expect(refusal instanceof ThrottlerException && refusal.details?.retryAfterSeconds).toBe(1);
  });

  it.each([
    ['exec rejects', () => Promise.reject(new Error('ECONNREFUSED'))],
    [
      'an entry errors',
      () =>
        Promise.resolve<Reply[]>([
          [new Error('OOM'), null],
          [null, null],
        ]),
    ],
    ['the transaction aborts', () => Promise.resolve(null)],
  ])('fails open on a record when %s', async (_label, exec) => {
    const down = failingRedis(exec);
    await expect(recordFixedWindowHit(down, logger as never, WINDOW)).resolves.toBeNull();
    await expect(consumeFixedWindowBudget(down, logger as never, { ...WINDOW, max: 0 })).resolves.toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('test throttle record failed, failing open'));
  });

  it('fails open on a read when redis errors', async () => {
    const down = failingRedis(
      () => Promise.resolve(null),
      () => Promise.reject(new Error('ECONNREFUSED')),
    );
    await expect(readFixedWindowCount(down, logger as never, WINDOW)).resolves.toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('test throttle read failed, failing open'));
  });
});
