// Proves the configured per-address auth limits hold for requests that arrive together, through the real auth
// client and the hub storage over a fake ioredis whose commands yield to the event loop (a transaction does not).
import { createAuthClient, INTERNAL_CLIENT_IP_HEADER } from '@repo/auth';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => {
  const store = new Map<string, { value: string; expiresAt: number | null }>();
  const failure: { next: Array<[Error | null, unknown]> | null | undefined; rejectWith?: Error } = { next: undefined };
  const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
  const live = (key: string) => {
    const entry = store.get(key);
    if (entry && entry.expiresAt !== null && Date.now() >= entry.expiresAt) store.delete(key);
    return store.get(key);
  };
  const setValue = (key: string, value: string, ttl: number | undefined, onlyIfMissing: boolean) => {
    if (onlyIfMissing && live(key)) return null;
    store.set(key, { value, expiresAt: ttl === undefined ? null : Date.now() + ttl * 1000 });
    return 'OK';
  };
  class FakeMulti {
    private readonly commands: Array<() => [Error | null, unknown]> = [];
    set(key: string, value: number, ...options: unknown[]): this {
      const exIndex = options.indexOf('EX');
      const ttl = exIndex === -1 ? undefined : Number(options[exIndex + 1]);
      this.commands.push(() => [null, setValue(key, String(value), ttl, options.includes('NX'))]);
      return this;
    }
    incr(key: string): this {
      this.commands.push(() => {
        const next = Number(live(key)?.value ?? 0) + 1;
        const entry = live(key);
        store.set(key, { value: String(next), expiresAt: entry?.expiresAt ?? null });
        return [null, next];
      });
      return this;
    }
    async exec(): Promise<Array<[Error | null, unknown]> | null> {
      await yieldToLoop();
      if (failure.rejectWith) throw failure.rejectWith;
      if (failure.next !== undefined) return failure.next;
      return this.commands.map((run) => run());
    }
  }
  class FakeRedis {
    on(): this {
      return this;
    }
    multi(): FakeMulti {
      return new FakeMulti();
    }
    async get(key: string): Promise<string | null> {
      await yieldToLoop();
      return live(key)?.value ?? null;
    }
    async set(key: string, value: string, ...options: unknown[]): Promise<string | null> {
      await yieldToLoop();
      const ttl = options[0] === 'EX' && typeof options[1] === 'number' ? options[1] : undefined;
      return setValue(key, value, ttl, false);
    }
    async del(key: string): Promise<number> {
      await yieldToLoop();
      return store.delete(key) ? 1 : 0;
    }
    async quit(): Promise<'OK'> {
      return 'OK';
    }
  }
  return { store, failure, FakeRedis };
});

vi.mock('ioredis', () => ({ default: redis.FakeRedis }));

import { createRedisSecondaryStorage } from '../redis-secondary-storage';

const SIGN_IN_URL = 'http://localhost/api/v1/auth/sign-in/email';
const SIGN_IN_LIMIT = 5;
const WINDOW_SECONDS = 60;

function createEmptyPrisma() {
  const model = new Proxy(
    {},
    {
      get: (_target, method) => async () => {
        if (method === 'findMany') return [];
        if (method === 'count') return 0;
        return null;
      },
    },
  );
  return new Proxy({}, { get: (_target, name) => (name === '$transaction' ? undefined : model) });
}

function buildAuth(relaxRateLimit: boolean) {
  const handle = createRedisSecondaryStorage();
  if (!handle) throw new Error('storage was not created');
  return createAuthClient({
    prismaClient: createEmptyPrisma() as never,
    secondaryStorage: handle.storage,
    relaxOrigins: true,
    relaxRateLimit,
  });
}

function signIn(auth: ReturnType<typeof buildAuth>, address: string): Promise<Response> {
  return auth.handler(
    new Request(SIGN_IN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [INTERNAL_CLIENT_IP_HEADER]: address },
      body: JSON.stringify({ email: 'nobody@example.com', password: 'wrong-password-123' }),
    }),
  );
}

const judged = (responses: Response[]) => responses.filter((response) => response.status !== 429);
const REJECTED_CREDENTIALS = 401;

describe('auth rate limits over the shared session store', () => {
  beforeEach(() => {
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    vi.stubEnv('DISABLE_AUTH_SESSION_CACHE', '');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    redis.store.clear();
    redis.failure.next = undefined;
    redis.failure.rejectWith = undefined;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it('judges at most the limit of sign-ins that arrive together from one address', async () => {
    const auth = buildAuth(false);

    const responses = await Promise.all(Array.from({ length: 50 }, () => signIn(auth, '203.0.113.10')));

    expect(judged(responses)).toHaveLength(SIGN_IN_LIMIT);
    expect(judged(responses).every((response) => response.status === REJECTED_CREDENTIALS)).toBe(true);
    expect(responses.filter((response) => response.status === 429)).toHaveLength(50 - SIGN_IN_LIMIT);
    for (const response of responses.filter((candidate) => candidate.status === 429)) {
      expect(response.headers.get('x-retry-after')).toBe(String(WINDOW_SECONDS));
    }
  });

  it('judges the limit in sequence, refuses the next one and judges again after the window', async () => {
    const auth = buildAuth(false);

    const first = [];
    for (let index = 0; index < SIGN_IN_LIMIT; index += 1) first.push(await signIn(auth, '203.0.113.11'));
    const sixth = await signIn(auth, '203.0.113.11');
    vi.setSystemTime(new Date(Date.now() + (WINDOW_SECONDS + 1) * 1000));
    const afterWindow = await signIn(auth, '203.0.113.11');

    expect(first.map((response) => response.status)).toEqual(Array(SIGN_IN_LIMIT).fill(REJECTED_CREDENTIALS));
    expect(sixth.status).toBe(429);
    expect(afterWindow.status).toBe(REJECTED_CREDENTIALS);
  });

  it('does not limit a second address while the first one is limited', async () => {
    const auth = buildAuth(false);
    await Promise.all(Array.from({ length: 20 }, () => signIn(auth, '203.0.113.12')));

    const limited = await signIn(auth, '203.0.113.12');
    const other = await signIn(auth, '203.0.113.13');

    expect(limited.status).toBe(429);
    expect(other.status).toBe(REJECTED_CREDENTIALS);
  });

  it('rejects the request instead of judging it when the counter transaction fails', async () => {
    const auth = buildAuth(false);
    redis.failure.next = null;

    expect((await signIn(auth, '203.0.113.15')).status).toBe(500);
  });

  it('rejects the request when the connection to the counter store fails', async () => {
    const auth = buildAuth(false);
    redis.failure.rejectWith = new Error('ECONNREFUSED');

    expect((await signIn(auth, '203.0.113.16')).status).toBe(500);
  });

  it('refuses nothing when the limiter is relaxed', async () => {
    const auth = buildAuth(true);

    const responses = await Promise.all(Array.from({ length: 50 }, () => signIn(auth, '203.0.113.14')));

    expect(responses.filter((response) => response.status === 429)).toHaveLength(0);
  });
});
