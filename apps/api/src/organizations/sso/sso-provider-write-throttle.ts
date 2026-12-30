import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { ThrottlerException, type ThrottleDetails } from 'src/common/errors/throttler.exception';
import { REDIS_CLIENT } from 'src/common/redis';
import { consumeFixedWindowBudget } from 'src/common/redis/fixed-window-budget';
import { LoggerService } from 'src/logger/logger.service';
import type { SsoDiscoveryPurpose } from './sso-discovery-budget';
import { shouldSkipSsoThrottles } from './sso-domain-check.throttle';

export const SSO_PROVIDER_WRITE_WINDOW_SECONDS = 60 * 60;
export const SSO_PROVIDER_WRITE_MAX_REQUESTS = 30;

export type SsoWriteCounter = 'organization' | 'user';

/** Bounds the saves and, on their own counters, the connection tests of a provider for the organization and for the caller. The service counts after its permission check. */
@Injectable()
export class SsoProviderWriteThrottle {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Logger(SsoProviderWriteThrottle.name) private readonly logger: LoggerService,
  ) {}

  /** `onFirstRefusal` runs once per counter and window, on its first refused hit, before the exception is thrown on. */
  async consume(
    organizationId: string,
    userId: string,
    purpose: SsoDiscoveryPurpose = 'save',
    onFirstRefusal?: (counter: SsoWriteCounter, details: ThrottleDetails) => Promise<void>,
  ): Promise<void> {
    if (shouldSkipSsoThrottles()) return;
    const prefix = purpose === 'connection-test' ? 'sso-provider-test' : 'sso-provider-write';
    const subjects: [SsoWriteCounter, string][] = [
      ['organization', `org:${organizationId}`],
      ['user', `user:${userId}`],
    ];
    for (const [counter, subject] of subjects) {
      try {
        await consumeFixedWindowBudget(this.redis, this.logger, {
          key: `${prefix}:${subject}`,
          max: SSO_PROVIDER_WRITE_MAX_REQUESTS,
          windowSeconds: SSO_PROVIDER_WRITE_WINDOW_SECONDS,
          logTag: 'sso-provider-write',
        });
      } catch (error) {
        if (error instanceof ThrottlerException && error.details?.firstRefusal) {
          await onFirstRefusal?.(counter, error.details);
        }
        throw error;
      }
    }
  }
}
