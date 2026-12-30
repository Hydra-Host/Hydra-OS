import { ThrottlerException } from 'src/common/errors/throttler.exception';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SsoDomainCheckThrottleGuard } from '../sso-domain-check.guard';

const KEYS = [
  'AUTH_BYPASS_ENABLED',
  'LOCAL_SIMULATION_ENABLED',
  'HH_ENV',
  'NODE_ENV',
  'AUTH_BYPASS_ALLOWED_ENVS',
] as const;

const contextFor = (ip: string) => ({
  switchToHttp: () => ({ getRequest: () => ({ ip }) }),
});

function redisWith(exec: ReturnType<typeof vi.fn>) {
  const chain = { set: vi.fn(), incr: vi.fn(), exec };
  chain.set.mockReturnValue(chain);
  chain.incr.mockReturnValue(chain);
  return { multi: vi.fn().mockReturnValue(chain), ttl: vi.fn().mockResolvedValue(42), chain };
}

function build(count: number) {
  const { multi, ttl, chain } = redisWith(
    vi.fn().mockResolvedValue([
      [null, count === 1 ? 'OK' : null],
      [null, count],
    ]),
  );
  const logger = { warn: vi.fn(), log: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const guard = new SsoDomainCheckThrottleGuard({ multi, ttl } as never, logger as never);
  return { guard, multi, chain, logger };
}

function buildFailing(error: Error) {
  const { multi } = redisWith(vi.fn().mockRejectedValue(error));
  const logger = { warn: vi.fn(), log: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const guard = new SsoDomainCheckThrottleGuard({ multi } as never, logger as never);
  return { guard, logger };
}

describe('SsoDomainCheckThrottleGuard', () => {
  beforeEach(() => {
    for (const key of KEYS) vi.stubEnv(key, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('counts per ip and sets the window atomically with the counter', async () => {
    const { guard, chain } = build(1);
    await expect(guard.canActivate(contextFor('1.2.3.4') as never)).resolves.toBe(true);
    expect(chain.set).toHaveBeenCalledWith('sso-domain-check:1.2.3.4', 0, 'EX', 60, 'NX');
    expect(chain.incr).toHaveBeenCalledWith('sso-domain-check:1.2.3.4');
    expect(chain.exec).toHaveBeenCalledTimes(1);
  });

  it('allows the request at the limit', async () => {
    const { guard } = build(20);
    await expect(guard.canActivate(contextFor('1.2.3.4') as never)).resolves.toBe(true);
  });

  it('throws once the per-ip counter exceeds the limit', async () => {
    const { guard } = build(21);
    await expect(guard.canActivate(contextFor('1.2.3.4') as never)).rejects.toBeInstanceOf(ThrottlerException);
  });

  it('states the budget and the time left of the window in the refusal', async () => {
    const { guard, logger } = build(21);

    const refusal = await guard.canActivate(contextFor('1.2.3.4') as never).catch((error: unknown) => error);

    expect(refusal instanceof ThrottlerException && refusal.details).toEqual({
      limit: 20,
      windowSeconds: 60,
      retryAfterSeconds: 42,
      firstRefusal: true,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('fails open (allows the request) and logs when redis is unavailable', async () => {
    const { guard, logger } = buildFailing(new Error('ECONNREFUSED'));
    await expect(guard.canActivate(contextFor('1.2.3.4') as never)).resolves.toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('failing open'));
  });

  it('skips the redis check entirely when the bypass policy is active', async () => {
    vi.stubEnv('LOCAL_SIMULATION_ENABLED', 'true');
    vi.stubEnv('HH_ENV', 'dev');
    vi.stubEnv('NODE_ENV', 'development');
    const { guard, multi } = build(999);
    await expect(guard.canActivate(contextFor('1.2.3.4') as never)).resolves.toBe(true);
    expect(multi).not.toHaveBeenCalled();
  });
});
