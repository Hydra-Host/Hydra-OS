import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { logWarning } from '../../logger/logger.service';
import type { RedisService } from '../../common/redis/redis.service';
import { buildChainRateLimitConfig, ChainRateLimitService } from '../chain-rate-limit.service';

vi.mock('../../logger/logger.service', () => ({
  logInfo: vi.fn(async () => {}),
  logError: vi.fn(async () => {}),
  logWarning: vi.fn(async () => {}),
  logDebug: vi.fn(async () => {}),
}));

function buildService(opts: {
  counts?: number[] | ((...args: unknown[]) => number | Promise<number>);
  reject?: boolean;
} = {}) {
  const incrWindow: Mock<(...args: any[]) => Promise<number>> = vi.fn(async (...args: unknown[]) => {
    if (opts.reject) throw new Error('redis down');
    const counts = opts.counts;
    if (typeof counts === 'function') return counts(...args);
    return counts?.shift() ?? 1;
  });
  const redis = { incrWindow } as unknown as RedisService;
  return {
    service: new ChainRateLimitService(redis, { limit: 2, windowS: 60, unknownLimit: 3, unknownWindowS: 3600 }),
    incrWindow,
  };
}

describe('chain rate limit service', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('passes while under the limit', async () => {
    const { service } = buildService({ counts: [1, 2] });
    await expect(service.check('10.0.0.1', 'job-1')).resolves.toBe(true);
    await expect(service.check('10.0.0.1', 'job-2')).resolves.toBe(true);
  });

  it('rejects once the incremented count exceeds the limit', async () => {
    const { service } = buildService({ counts: [1, 2, 3, 4] });
    expect(await service.check('10.0.0.1')).toBe(true);
    expect(await service.check('10.0.0.1')).toBe(true);
    expect(await service.check('10.0.0.1')).toBe(false);
    expect(await service.check('10.0.0.1')).toBe(false);
  });

  it('keys the fixed window on the client IP', async () => {
    const { service, incrWindow } = buildService({ counts: [1] });
    await service.check('192.168.7.7', 'job-1');
    expect(incrWindow).toHaveBeenCalledWith('rl:chain:192.168.7.7', 60, 'job-1');
  });

  it('tracks IPs in separate windows', async () => {
    const { service } = buildService({ counts: [3, 1] });
    expect(await service.check('10.0.0.1')).toBe(false);
    expect(await service.check('10.0.0.2')).toBe(true);
  });

  it('fails open when Redis errors, warning once per outage', async () => {
    const { service } = buildService({ reject: true });
    await expect(service.check('10.0.0.1', 'job-1')).resolves.toBe(true);
    await expect(service.check('10.0.0.1', 'job-2')).resolves.toBe(true);
    expect(vi.mocked(logWarning)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logWarning).mock.calls[0]?.[0]).toContain('failing open');
  });

  it('warns again after a recovery between outages', async () => {
    let fail = false;
    const { service } = buildService({ counts: () => (fail ? Promise.reject(new Error('redis down')) : 1) });
    await expect(service.check('10.0.0.1')).resolves.toBe(true);
    fail = true;
    await expect(service.check('10.0.0.1')).resolves.toBe(true);
    fail = false;
    await expect(service.check('10.0.0.1')).resolves.toBe(true);
    fail = true;
    await expect(service.check('10.0.0.1')).resolves.toBe(true);
    expect(vi.mocked(logWarning)).toHaveBeenCalledTimes(2);
  });

  it('enforces the sustained unknown-device write limit under its own key and window', async () => {
    const { service, incrWindow } = buildService({ counts: [1, 2, 3, 4] });
    expect(await service.checkUnknownWrite('10.0.0.9', 'job-1')).toBe(true);
    expect(await service.checkUnknownWrite('10.0.0.9', 'job-2')).toBe(true);
    expect(await service.checkUnknownWrite('10.0.0.9', 'job-3')).toBe(true);
    expect(await service.checkUnknownWrite('10.0.0.9', 'job-4')).toBe(false);
    expect(incrWindow).toHaveBeenCalledWith('rl:chain:unknown:10.0.0.9', 3600, 'job-1');
  });

  it('fails open on checkUnknownWrite when Redis errors', async () => {
    const { service } = buildService({ reject: true });
    await expect(service.checkUnknownWrite('10.0.0.9', 'job-1')).resolves.toBe(true);
    expect(vi.mocked(logWarning)).toHaveBeenCalledTimes(1);
  });

  it('reads limit and window from env, keeping positive defaults', () => {
    expect(
      buildChainRateLimitConfig({
        IPXE_CHAIN_RATE_LIMIT: '120',
        IPXE_CHAIN_RATE_WINDOW_S: '30',
        IPXE_CHAIN_UNKNOWN_RATE_LIMIT: '50',
        IPXE_CHAIN_UNKNOWN_RATE_WINDOW_S: '1800',
      } as NodeJS.ProcessEnv),
    ).toEqual({
      limit: 120,
      windowS: 30,
      unknownLimit: 50,
      unknownWindowS: 1800,
    });
    expect(buildChainRateLimitConfig({} as NodeJS.ProcessEnv)).toEqual({
      limit: 10,
      windowS: 60,
      unknownLimit: 20,
      unknownWindowS: 3600,
    });
    expect(
      buildChainRateLimitConfig({
        IPXE_CHAIN_RATE_LIMIT: '0',
        IPXE_CHAIN_RATE_WINDOW_S: '-5',
        IPXE_CHAIN_UNKNOWN_RATE_LIMIT: 'abc',
        IPXE_CHAIN_UNKNOWN_RATE_WINDOW_S: '0',
      } as NodeJS.ProcessEnv),
    ).toEqual({
      limit: 10,
      windowS: 60,
      unknownLimit: 20,
      unknownWindowS: 3600,
    });
  });
});
