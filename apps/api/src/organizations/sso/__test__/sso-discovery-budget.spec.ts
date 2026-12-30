// Proves the attempt budget and the failure lockout of SSO discovery, for the organization and for the user,
// and the save budget of the provider routes. Setup: an in-memory stand-in for the redis commands that the fixed-window budgets use.
import { ThrottlerException } from 'src/common/errors/throttler.exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SSO_DISCOVERY_LOCKOUT_SECONDS,
  SSO_DISCOVERY_MAX_ATTEMPTS,
  SSO_DISCOVERY_MAX_FAILURES,
  SSO_DISCOVERY_WINDOW_SECONDS,
  SsoDiscoveryBudget,
} from '../sso-discovery-budget';
import {
  SSO_PROVIDER_WRITE_MAX_REQUESTS,
  SSO_PROVIDER_WRITE_WINDOW_SECONDS,
  SsoProviderWriteThrottle,
} from '../sso-provider-write-throttle';
import { memoryRedis } from './memory-redis';

const KEYS = [
  'AUTH_BYPASS_ENABLED',
  'LOCAL_SIMULATION_ENABLED',
  'HH_ENV',
  'NODE_ENV',
  'AUTH_BYPASS_ALLOWED_ENVS',
] as const;

function build() {
  const memory = memoryRedis();
  const logger = { warn: vi.fn(), log: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { ...memory, logger, budget: new SsoDiscoveryBudget(memory.redis as never, logger as never) };
}

describe('SsoDiscoveryBudget', () => {
  beforeEach(() => {
    for (const key of KEYS) vi.stubEnv(key, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('counts an attempt for the organization and for the user, each in an hour window', async () => {
    const { budget, counters, windows } = build();

    await budget.consume('org-1', 'user-1');

    expect(Object.fromEntries(counters)).toEqual({ 'sso-discovery:org:org-1': 1, 'sso-discovery:user:user-1': 1 });
    expect(windows.get('sso-discovery:org:org-1')).toBe(SSO_DISCOVERY_WINDOW_SECONDS);
    expect(windows.get('sso-discovery:user:user-1')).toBe(SSO_DISCOVERY_WINDOW_SECONDS);
  });

  it('throttles the organization past its attempts, whichever user asks', async () => {
    const { budget } = build();
    for (let attempt = 0; attempt < SSO_DISCOVERY_MAX_ATTEMPTS; attempt += 1) {
      await budget.consume('org-1', `user-${attempt}`);
    }

    await expect(budget.consume('org-1', 'another-user')).rejects.toBeInstanceOf(ThrottlerException);
    await expect(budget.consume('org-2', 'another-user')).resolves.toBeUndefined();
  });

  it('throttles the user past their attempts, whichever organization they act in', async () => {
    const { budget } = build();
    for (let attempt = 0; attempt < SSO_DISCOVERY_MAX_ATTEMPTS; attempt += 1) {
      await budget.consume(`org-${attempt}`, 'user-1');
    }

    await expect(budget.consume('org-new', 'user-1')).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('locks the organization and the user out after repeated failures, and spends no attempt during the lockout', async () => {
    const { budget, counters, windows } = build();
    for (let failure = 0; failure < SSO_DISCOVERY_MAX_FAILURES; failure += 1) {
      await budget.recordFailure('org-1', 'user-1');
    }

    await expect(budget.consume('org-1', 'user-2')).rejects.toBeInstanceOf(ThrottlerException);
    await expect(budget.consume('org-2', 'user-1')).rejects.toBeInstanceOf(ThrottlerException);
    await expect(budget.consume('org-2', 'user-2')).resolves.toBeUndefined();
    expect(windows.get('sso-discovery-failures:org:org-1')).toBe(SSO_DISCOVERY_LOCKOUT_SECONDS);
    expect(counters.has('sso-discovery:org:org-1')).toBe(false);
  });

  it('states the lockout limit, its length and the time left on the refusal, without marking a first refusal', async () => {
    const { budget } = build();
    for (let failure = 0; failure < SSO_DISCOVERY_MAX_FAILURES; failure += 1) {
      await budget.recordFailure('org-1', 'user-1');
    }

    const refusal = await budget.consume('org-1', 'user-1').catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ThrottlerException);
    expect(refusal instanceof ThrottlerException && refusal.details).toEqual({
      limit: SSO_DISCOVERY_MAX_FAILURES,
      windowSeconds: SSO_DISCOVERY_LOCKOUT_SECONDS,
      retryAfterSeconds: SSO_DISCOVERY_LOCKOUT_SECONDS,
      firstRefusal: false,
    });
  });

  it('answers a lockout of both subjects with the longest time left among them', async () => {
    const { budget, windows } = build();
    for (let failure = 0; failure < SSO_DISCOVERY_MAX_FAILURES; failure += 1) {
      await budget.recordFailure('org-1', 'user-1');
    }
    windows.set('sso-discovery-failures:org:org-1', 240);
    windows.set('sso-discovery-failures:user:user-1', 840);

    const refusal = await budget.consume('org-1', 'user-1').catch((error: unknown) => error);

    expect(refusal instanceof ThrottlerException && refusal.details?.retryAfterSeconds).toBe(840);
  });

  it('counts a connection test on its own keys for the organization and for the user', async () => {
    const { budget, counters, windows } = build();

    await budget.consume('org-1', 'user-1', 'connection-test');

    expect(Object.fromEntries(counters)).toEqual({
      'sso-discovery-test:org:org-1': 1,
      'sso-discovery-test:user:user-1': 1,
    });
    expect(windows.get('sso-discovery-test:org:org-1')).toBe(SSO_DISCOVERY_WINDOW_SECONDS);
    expect(windows.get('sso-discovery-test:user:user-1')).toBe(SSO_DISCOVERY_WINDOW_SECONDS);
  });

  it('keeps a save possible after the organization used all its connection tests', async () => {
    const { budget } = build();
    for (let attempt = 0; attempt < SSO_DISCOVERY_MAX_ATTEMPTS; attempt += 1) {
      await budget.consume('org-1', `user-${attempt}`, 'connection-test');
    }

    await expect(budget.consume('org-1', 'another-user')).resolves.toBeUndefined();
  });

  it('throttles the organization past its connection tests, whichever user asks', async () => {
    const { budget } = build();
    for (let attempt = 0; attempt < SSO_DISCOVERY_MAX_ATTEMPTS; attempt += 1) {
      await budget.consume('org-1', `user-${attempt}`, 'connection-test');
    }

    await expect(budget.consume('org-1', 'another-user', 'connection-test')).rejects.toBeInstanceOf(ThrottlerException);
    await expect(budget.consume('org-2', 'another-user', 'connection-test')).resolves.toBeUndefined();
  });

  it('keeps a save possible for a user who used all their connection tests', async () => {
    const { budget } = build();
    for (let attempt = 0; attempt < SSO_DISCOVERY_MAX_ATTEMPTS; attempt += 1) {
      await budget.consume('org-1', 'user-1', 'connection-test');
    }

    await expect(budget.consume('org-1', 'user-1', 'connection-test')).rejects.toBeInstanceOf(ThrottlerException);
    await expect(budget.consume('org-1', 'user-1')).resolves.toBeUndefined();
  });

  it('throttles the user past their connection tests, whichever organization they act in', async () => {
    const { budget } = build();
    for (let attempt = 0; attempt < SSO_DISCOVERY_MAX_ATTEMPTS; attempt += 1) {
      await budget.consume(`org-${attempt}`, 'user-1', 'connection-test');
    }

    await expect(budget.consume('org-new', 'user-1', 'connection-test')).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('stops a connection test during the failure lockout', async () => {
    const { budget, counters } = build();
    for (let failure = 0; failure < SSO_DISCOVERY_MAX_FAILURES; failure += 1) {
      await budget.recordFailure('org-1', 'user-1');
    }

    await expect(budget.consume('org-1', 'user-2', 'connection-test')).rejects.toBeInstanceOf(ThrottlerException);
    await expect(budget.consume('org-2', 'user-1', 'connection-test')).rejects.toBeInstanceOf(ThrottlerException);
    expect(counters.has('sso-discovery-test:org:org-1')).toBe(false);
  });

  it('allows the attempts before the failure limit', async () => {
    const { budget } = build();
    for (let failure = 0; failure < SSO_DISCOVERY_MAX_FAILURES - 1; failure += 1) {
      await budget.recordFailure('org-1', 'user-1');
    }

    await expect(budget.consume('org-1', 'user-1')).resolves.toBeUndefined();
  });

  it('fails open and warns when redis is unavailable', async () => {
    const { budget, redis, logger } = build();
    redis.get.mockRejectedValue(new Error('down'));
    redis.multi.mockImplementation(() => {
      throw new Error('down');
    });

    await expect(budget.consume('org-1', 'user-1')).resolves.toBeUndefined();
    await expect(budget.recordFailure('org-1', 'user-1')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalled();
  });

  it('counts nothing under the local simulation bypass', async () => {
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', 'true');
    vi.stubEnv('HH_ENV', 'dev');
    const { budget, redis } = build();

    await budget.consume('org-1', 'user-1');
    await budget.recordFailure('org-1', 'user-1');

    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.multi).not.toHaveBeenCalled();
  });
});

describe('SsoProviderWriteThrottle', () => {
  beforeEach(() => {
    for (const key of KEYS) vi.stubEnv(key, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const throttleFor = (redis: unknown) => new SsoProviderWriteThrottle(redis as never, { warn: vi.fn() } as never);

  it('counts a save for the organization and for the user', async () => {
    const { redis, counters } = memoryRedis();

    await expect(throttleFor(redis).consume('org-1', 'user-1', 'save')).resolves.toBeUndefined();

    expect(Object.fromEntries(counters)).toEqual({
      'sso-provider-write:org:org-1': 1,
      'sso-provider-write:user:user-1': 1,
    });
  });

  it('counts a save when no purpose is given', async () => {
    const { redis, counters } = memoryRedis();

    await throttleFor(redis).consume('org-1', 'user-1');

    expect([...counters.keys()]).toEqual(['sso-provider-write:org:org-1', 'sso-provider-write:user:user-1']);
  });

  it('counts a connection test on its own keys for the organization and for the user', async () => {
    const { redis, counters } = memoryRedis();

    await throttleFor(redis).consume('org-1', 'user-1', 'connection-test');

    expect(Object.fromEntries(counters)).toEqual({
      'sso-provider-test:org:org-1': 1,
      'sso-provider-test:user:user-1': 1,
    });
  });

  it('keeps the window of an hour on each counter', async () => {
    const { redis, windows } = memoryRedis();

    await throttleFor(redis).consume('org-1', 'user-1');

    expect([...windows.values()]).toEqual([SSO_PROVIDER_WRITE_WINDOW_SECONDS, SSO_PROVIDER_WRITE_WINDOW_SECONDS]);
  });

  it('throttles the organization past its saves', async () => {
    const { redis } = memoryRedis();
    for (let save = 0; save < SSO_PROVIDER_WRITE_MAX_REQUESTS; save += 1) {
      await throttleFor(redis).consume('org-1', `user-${save}`);
    }

    await expect(throttleFor(redis).consume('org-1', 'another-user')).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('reports the limit and the window of the counter that refused, with the time left', async () => {
    const { redis } = memoryRedis();
    for (let save = 0; save < SSO_PROVIDER_WRITE_MAX_REQUESTS; save += 1) {
      await throttleFor(redis).consume('org-1', `user-${save}`);
    }

    const refusal = await throttleFor(redis)
      .consume('org-1', 'another-user')
      .catch((error: unknown) => error);

    expect(refusal).toBeInstanceOf(ThrottlerException);
    expect(refusal instanceof ThrottlerException && refusal.details).toEqual({
      limit: SSO_PROVIDER_WRITE_MAX_REQUESTS,
      windowSeconds: SSO_PROVIDER_WRITE_WINDOW_SECONDS,
      retryAfterSeconds: SSO_PROVIDER_WRITE_WINDOW_SECONDS,
      firstRefusal: true,
    });
  });

  it('names the counter once per window on the first refused request only', async () => {
    const { redis } = memoryRedis();
    const onFirstRefusal = vi.fn().mockResolvedValue(undefined);
    for (let save = 0; save < SSO_PROVIDER_WRITE_MAX_REQUESTS; save += 1) {
      await throttleFor(redis).consume('org-1', `user-${save}`);
    }

    for (let refused = 0; refused < 3; refused += 1) {
      await expect(throttleFor(redis).consume('org-1', 'user-x', 'save', onFirstRefusal)).rejects.toBeInstanceOf(
        ThrottlerException,
      );
    }

    expect(onFirstRefusal).toHaveBeenCalledTimes(1);
    expect(onFirstRefusal).toHaveBeenCalledWith(
      'organization',
      expect.objectContaining({ limit: SSO_PROVIDER_WRITE_MAX_REQUESTS, firstRefusal: true }),
    );
  });

  it('waits for the first-refusal callback before it throws the refusal', async () => {
    const { redis } = memoryRedis();
    let finish: () => void = () => undefined;
    const onFirstRefusal = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    for (let save = 0; save < SSO_PROVIDER_WRITE_MAX_REQUESTS; save += 1) {
      await throttleFor(redis).consume('org-1', `user-${save}`);
    }

    let settled = false;
    const refusal = throttleFor(redis)
      .consume('org-1', 'user-x', 'save', onFirstRefusal)
      .catch((error: unknown) => error)
      .finally(() => {
        settled = true;
      });
    await vi.waitFor(() => expect(onFirstRefusal).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    expect(settled).toBe(false);

    finish();

    expect(await refusal).toBeInstanceOf(ThrottlerException);
  });

  it('names the user counter when only the caller used all the saves', async () => {
    const { redis } = memoryRedis();
    const onFirstRefusal = vi.fn().mockResolvedValue(undefined);
    for (let save = 0; save < SSO_PROVIDER_WRITE_MAX_REQUESTS; save += 1) {
      await throttleFor(redis).consume(`org-${save}`, 'user-1');
    }

    await expect(throttleFor(redis).consume('org-new', 'user-1', 'save', onFirstRefusal)).rejects.toBeInstanceOf(
      ThrottlerException,
    );

    expect(onFirstRefusal).toHaveBeenCalledWith('user', expect.objectContaining({ firstRefusal: true }));
  });

  it('keeps a save allowed after the organization and the user used all their connection tests', async () => {
    const { redis } = memoryRedis();
    for (let test = 0; test < SSO_PROVIDER_WRITE_MAX_REQUESTS; test += 1) {
      await throttleFor(redis).consume('org-1', 'user-1', 'connection-test');
    }

    await expect(throttleFor(redis).consume('org-1', 'user-1', 'connection-test')).rejects.toBeInstanceOf(
      ThrottlerException,
    );
    await expect(throttleFor(redis).consume('org-1', 'user-1', 'save')).resolves.toBeUndefined();
  });

  it('counts nothing under the local simulation bypass', async () => {
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', 'true');
    vi.stubEnv('HH_ENV', 'dev');
    const { redis, counters } = memoryRedis();

    await throttleFor(redis).consume('org-1', 'user-1');

    expect(counters.size).toBe(0);
  });
});
