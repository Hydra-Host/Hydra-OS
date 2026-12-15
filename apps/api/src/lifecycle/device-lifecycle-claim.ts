import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { randomUUID } from 'node:crypto';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { REDIS_CLIENT } from 'src/common/redis';
import { deviceLifecycleClaim } from 'src/common/redis/redis-keys';
import { LoggerService } from 'src/logger/logger.service';

// Bounds the hold left by a crashed request; a request that outlives it simply loses exclusivity.
export const DEVICE_LIFECYCLE_CLAIM_TTL_MS = 60_000;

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

  // The TTL frees a claim whose release failed, so a release error must not fail a request that already dispatched.
  async release(deviceId: string, token: string): Promise<void> {
    try {
      await this.redis.eval(RELEASE_IF_OWNER_LUA, 1, deviceLifecycleClaim(deviceId), token);
    } catch (error) {
      this.logger.warn(`Failed to release lifecycle claim for device ${deviceId}: ${getErrorMessage(error)}`);
    }
  }
}
