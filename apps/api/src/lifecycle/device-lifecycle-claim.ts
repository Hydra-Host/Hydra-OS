import { ConflictException, Inject, Injectable } from '@nestjs/common';
import { sleep } from '@repo/utils';
import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { REDIS_CLIENT } from 'src/common/redis';
import { deviceLifecycleClaim } from 'src/common/redis/redis-keys';
import { LoggerService } from 'src/logger/logger.service';

// Bounds the hold left by a crashed request; a request that outlives it simply loses exclusivity.
export const DEVICE_LIFECYCLE_CLAIM_TTL_MS = 60_000;
// Longer than the claim lives, so the claim of a crashed request cannot fail work that nothing retries.
const OUTLIVE_CLAIM_WAIT_MS = DEVICE_LIFECYCLE_CLAIM_TTL_MS + 15_000;
const CLAIM_POLL_MS = 500;

const RELEASE_IF_OWNER_LUA = `
if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0
`;

// Independent owner-checked Redis mutex. Other hosts keep their own copies, including apps/zctrl.
// Each guards unrelated keys and TTLs, so none shares code with the others.
@Injectable()
export class DeviceLifecycleClaim {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Logger(DeviceLifecycleClaim.name) private readonly logger: LoggerService,
  ) {}

  async acquire(deviceId: string): Promise<string | null> {
    const token = randomUUID();
    const claimed = await this.redis.set(
      deviceLifecycleClaim(deviceId),
      token,
      'PX',
      DEVICE_LIFECYCLE_CLAIM_TTL_MS,
      'NX',
    );
    return claimed === 'OK' ? token : null;
  }

  async acquireWithin(deviceId: string, waitMs: number): Promise<string | null> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const token = await this.acquire(deviceId);
      if (token || Date.now() >= deadline) return token;
      await sleep(CLAIM_POLL_MS);
    }
  }

  async runExclusive<T>(deviceId: string, work: () => Promise<T>): Promise<T> {
    const token = await this.acquireWithin(deviceId, OUTLIVE_CLAIM_WAIT_MS);
    if (!token) throw new ConflictException(`Device ${deviceId} is still held by another lifecycle request`);
    try {
      return await work();
    } finally {
      await this.release(deviceId, token);
    }
  }

  // The TTL frees a claim whose release failed, so a release error must not fail a request that already dispatched.
  async release(deviceId: string, token: string): Promise<void> {
    try {
      await this.redis.eval(RELEASE_IF_OWNER_LUA, 1, deviceLifecycleClaim(deviceId), token);
    } catch (error) {
      this.logger.warn(`Failed to release lifecycle claim for device ${deviceId}: ${getErrorMessage(error)}`);
    }
  }
}
