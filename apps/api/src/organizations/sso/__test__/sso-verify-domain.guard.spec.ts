import { ThrottlerException } from 'src/common/errors/throttler.exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SsoVerifyDomainThrottleGuard } from '../sso-verify-domain.guard';

const KEYS = [
  'AUTH_BYPASS_ENABLED',
  'LOCAL_SIMULATION_ENABLED',
  'HH_ENV',
  'NODE_ENV',
  'AUTH_BYPASS_ALLOWED_ENVS',
] as const;

function redisWith(exec: ReturnType<typeof vi.fn>) {
  const chain = { set: vi.fn(), incr: vi.fn(), exec };
  chain.set.mockReturnValue(chain);
  chain.incr.mockReturnValue(chain);
  return { multi: vi.fn().mockReturnValue(chain), ttl: vi.fn().mockResolvedValue(42), chain };
}

function counting(count: number) {
  return redisWith(
    vi.fn().mockResolvedValue([
      [null, null],
      [null, count],
    ]),
  );
}

function build(redis: { multi: ReturnType<typeof vi.fn>; ttl: ReturnType<typeof vi.fn> }) {
  const logger = { warn: vi.fn(), log: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const context = { organizationId: 'org-1' };
  return { guard: new SsoVerifyDomainThrottleGuard(redis as never, context as never, logger as never), logger };
}

describe('SsoVerifyDomainThrottleGuard', () => {
  beforeEach(() => {
    for (const key of KEYS) vi.stubEnv(key, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('counts per organization and sets the window atomically with the counter', async () => {
    const redis = counting(1);
    await expect(build(redis).guard.canActivate()).resolves.toBe(true);
    expect(redis.chain.set).toHaveBeenCalledWith('sso-verify-domain:org-1', 0, 'EX', 60, 'NX');
    expect(redis.chain.incr).toHaveBeenCalledWith('sso-verify-domain:org-1');
    expect(redis.chain.exec).toHaveBeenCalledTimes(1);
  });

  it('allows up to the budget and throttles beyond it', async () => {
    await expect(build(counting(6)).guard.canActivate()).resolves.toBe(true);
    await expect(build(counting(7)).guard.canActivate()).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('states the budget and the time left of the window in the refusal', async () => {
    const { guard, logger } = build(counting(7));

    const refusal = await guard.canActivate().catch((error: unknown) => error);

    expect(refusal instanceof ThrottlerException && refusal.details).toEqual({
      limit: 6,
      windowSeconds: 60,
      retryAfterSeconds: 42,
      firstRefusal: true,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('fails open and warns when redis is unavailable', async () => {
    const redis = redisWith(vi.fn().mockRejectedValue(new Error('down')));
    const { guard, logger } = build(redis);
    await expect(guard.canActivate()).resolves.toBe(true);
    expect(logger.warn).toHaveBeenCalled();
  });
});
