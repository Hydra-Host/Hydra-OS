// Proves the attempt budget and the failure lockout of SSO discovery, for the organization and for the user,
// and the save budget of the provider routes. Setup: an in-memory stand-in for the two redis commands in use.
import { ThrottlerException } from 'src/common/errors/throttler.exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SSO_DISCOVERY_LOCKOUT_SECONDS,
  SSO_DISCOVERY_MAX_ATTEMPTS,
  SSO_DISCOVERY_MAX_FAILURES,
  SSO_DISCOVERY_WINDOW_SECONDS,
  SsoDiscoveryBudget,
} from '../sso-discovery-budget';
import { SSO_PROVIDER_WRITE_MAX_REQUESTS, SsoProviderWriteThrottleGuard } from '../sso-provider-write.guard';

const KEYS = [
  'AUTH_BYPASS_ENABLED',
  'LOCAL_SIMULATION_ENABLED',
  'HH_ENV',
  'NODE_ENV',
  'AUTH_BYPASS_ALLOWED_ENVS',
] as const;

function memoryRedis() {
  const counters = new Map<string, number>();
  const windows = new Map<string, number>();
  const redis = {
    get: vi.fn((key: string) => Promise.resolve(counters.has(key) ? String(counters.get(key)) : null)),
    multi: vi.fn(() => {
      const steps: (() => [null, unknown])[] = [];
      const chain = {
        set: (key: string, value: number, _mode: string, seconds: number) => {
          steps.push(() => {
            if (!counters.has(key)) {
              counters.set(key, value);
              windows.set(key, seconds);
            }
            return [null, 'OK'];
          });
          return chain;
        },
        incr: (key: string) => {
          steps.push(() => {
            counters.set(key, (counters.get(key) ?? 0) + 1);
            return [null, counters.get(key)];
          });
          return chain;
        },
        exec: () => Promise.resolve(steps.map((step) => step())),
      };
      return chain;
    }),
  };
  return { redis, counters, windows };
}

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

describe('SsoProviderWriteThrottleGuard', () => {
  beforeEach(() => {
    for (const key of KEYS) vi.stubEnv(key, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const guardFor = (redis: unknown, context: { organizationId: string; userId: string }) =>
    new SsoProviderWriteThrottleGuard(redis as never, context as never, { warn: vi.fn() } as never);

  it('counts a save for the organization and for the user', async () => {
    const { redis, counters } = memoryRedis();

    await expect(guardFor(redis, { organizationId: 'org-1', userId: 'user-1' }).canActivate()).resolves.toBe(true);

    expect(Object.fromEntries(counters)).toEqual({
      'sso-provider-write:org:org-1': 1,
      'sso-provider-write:user:user-1': 1,
    });
  });

  it('throttles the organization past its saves', async () => {
    const { redis } = memoryRedis();
    for (let save = 0; save < SSO_PROVIDER_WRITE_MAX_REQUESTS; save += 1) {
      await guardFor(redis, { organizationId: 'org-1', userId: `user-${save}` }).canActivate();
    }

    await expect(
      guardFor(redis, { organizationId: 'org-1', userId: 'another-user' }).canActivate(),
    ).rejects.toBeInstanceOf(ThrottlerException);
  });
});
