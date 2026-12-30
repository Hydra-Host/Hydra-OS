// Proves the claim is one atomic SET NX with a TTL, and that release only deletes the caller's own claim.
import { ConflictException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { REDIS_CLIENT } from 'src/common/redis';
import { deviceLifecycleClaim } from 'src/common/redis/redis-keys';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_LIFECYCLE_CLAIM_TTL_MS, DeviceLifecycleClaim } from '../device-lifecycle-claim';

function fakeRedis() {
  const store = new Map<string, string>();
  return {
    store,
    set: vi.fn(async (key: string, value: string, _px: 'PX', _ttl: number, nx: 'NX') => {
      if (nx === 'NX' && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }),
    eval: vi.fn(async (_script: string, _keys: number, key: string, token: string) => {
      if (store.get(key) !== token) return 0;
      store.delete(key);
      return 1;
    }),
  };
}

describe('DeviceLifecycleClaim', () => {
  const logger = { warn: vi.fn() };
  let redis: ReturnType<typeof fakeRedis>;
  let claim: DeviceLifecycleClaim;

  beforeEach(async () => {
    vi.clearAllMocks();
    redis = fakeRedis();
    const moduleRef = await Test.createTestingModule({
      providers: [
        DeviceLifecycleClaim,
        { provide: REDIS_CLIENT, useValue: redis },
        { provide: 'LoggerServiceDeviceLifecycleClaim', useValue: logger },
      ],
    }).compile();
    claim = moduleRef.get(DeviceLifecycleClaim);
  });

  it('claims with a single SET NX carrying the TTL', async () => {
    const token = await claim.acquire('device-1');

    expect(token).toEqual(expect.any(String));
    expect(redis.set).toHaveBeenCalledWith(
      deviceLifecycleClaim('device-1'),
      token,
      'PX',
      DEVICE_LIFECYCLE_CLAIM_TTL_MS,
      'NX',
    );
  });

  it('refuses a second claim on the same device until the first is released', async () => {
    const first = await claim.acquire('device-1');

    expect(await claim.acquire('device-1')).toBeNull();
    expect(await claim.acquire('device-2')).toEqual(expect.any(String));

    await claim.release('device-1', first ?? '');
    expect(await claim.acquire('device-1')).toEqual(expect.any(String));
  });

  it('waits for a claim that is released in time and gives up on one that is not', async () => {
    vi.useFakeTimers();
    try {
      const first = await claim.acquire('device-1');
      const waiting = claim.acquireWithin('device-1', 5_000);
      await vi.advanceTimersByTimeAsync(2_000);
      await claim.release('device-1', first ?? '');
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await waiting).toEqual(expect.any(String));

      const starved = claim.acquireWithin('device-1', 5_000);
      await vi.advanceTimersByTimeAsync(6_000);
      expect(await starved).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('runs exclusive work once a crashed holder has expired, and frees the claim when the work fails', async () => {
    vi.useFakeTimers();
    try {
      await claim.acquire('device-1');
      setTimeout(() => redis.store.clear(), DEVICE_LIFECYCLE_CLAIM_TTL_MS);
      const work = vi.fn(async () => {
        expect(redis.store.size).toBe(1);
        throw new Error('work failed');
      });
      const failed = expect(claim.runExclusive('device-1', work)).rejects.toThrow('work failed');
      await vi.advanceTimersByTimeAsync(DEVICE_LIFECYCLE_CLAIM_TTL_MS + 1_000);
      await failed;
      expect(redis.store.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses exclusive work with a 409 while another request keeps the claim', async () => {
    vi.spyOn(claim, 'acquireWithin').mockResolvedValue(null);
    const work = vi.fn();

    await expect(claim.runExclusive('device-1', work)).rejects.toBeInstanceOf(ConflictException);

    expect(work).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it('does not release a claim that another request now holds', async () => {
    const stale = await claim.acquire('device-1');
    redis.store.set(deviceLifecycleClaim('device-1'), 'newer-holder');

    await claim.release('device-1', stale ?? '');

    expect(redis.store.get(deviceLifecycleClaim('device-1'))).toBe('newer-holder');
  });

  it('logs and swallows a release failure, leaving the TTL to free the claim', async () => {
    redis.eval.mockRejectedValueOnce(new Error('redis down'));

    await expect(claim.release('device-1', 'token')).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('redis down'));
  });
});
