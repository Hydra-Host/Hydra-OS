import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { ThrottlerException } from 'src/common/errors/throttler.exception';
import { REDIS_CLIENT } from 'src/common/redis';
import {
  consumeFixedWindowBudget,
  readFixedWindowCount,
  readRetryAfterSeconds,
  recordFixedWindowHit,
} from 'src/common/redis/fixed-window-budget';
import { LoggerService } from 'src/logger/logger.service';
import { shouldSkipSsoThrottles } from './sso-domain-check.throttle';

export const SSO_DISCOVERY_WINDOW_SECONDS = 60 * 60;
export const SSO_DISCOVERY_MAX_ATTEMPTS = 10;
export const SSO_DISCOVERY_LOCKOUT_SECONDS = 15 * 60;
export const SSO_DISCOVERY_MAX_FAILURES = 5;

export type SsoDiscoveryPurpose = 'save' | 'connection-test';

/** Each discovery is an outbound request to a URL that the caller chose, so the organization and the user each have a budget; a connection test has its own budgets, so it never spends the saves. */
@Injectable()
export class SsoDiscoveryBudget {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Logger(SsoDiscoveryBudget.name) private readonly logger: LoggerService,
  ) {}

  /** Throws 429 during a lockout, and when the organization or the user has no attempt left in the window. */
  async consume(organizationId: string, userId: string, purpose: SsoDiscoveryPurpose = 'save'): Promise<void> {
    if (shouldSkipSsoThrottles()) return;
    const lockedWaits: number[] = [];
    for (const subject of this.subjects(organizationId, userId)) {
      const lockout = {
        key: `sso-discovery-failures:${subject}`,
        windowSeconds: SSO_DISCOVERY_LOCKOUT_SECONDS,
        logTag: 'sso-discovery',
      };
      const failures = await readFixedWindowCount(this.redis, this.logger, lockout);
      if (failures >= SSO_DISCOVERY_MAX_FAILURES) {
        lockedWaits.push(await readRetryAfterSeconds(this.redis, this.logger, lockout));
      }
    }
    if (lockedWaits.length > 0) {
      throw new ThrottlerException({
        limit: SSO_DISCOVERY_MAX_FAILURES,
        windowSeconds: SSO_DISCOVERY_LOCKOUT_SECONDS,
        retryAfterSeconds: Math.max(...lockedWaits),
        firstRefusal: false,
      });
    }
    const prefix = purpose === 'connection-test' ? 'sso-discovery-test' : 'sso-discovery';
    for (const subject of this.subjects(organizationId, userId)) {
      await consumeFixedWindowBudget(this.redis, this.logger, {
        key: `${prefix}:${subject}`,
        max: SSO_DISCOVERY_MAX_ATTEMPTS,
        windowSeconds: SSO_DISCOVERY_WINDOW_SECONDS,
        logTag: 'sso-discovery',
      });
    }
  }

  async recordFailure(organizationId: string, userId: string): Promise<void> {
    if (shouldSkipSsoThrottles()) return;
    for (const subject of this.subjects(organizationId, userId)) {
      await recordFixedWindowHit(this.redis, this.logger, {
        key: `sso-discovery-failures:${subject}`,
        windowSeconds: SSO_DISCOVERY_LOCKOUT_SECONDS,
        logTag: 'sso-discovery',
      });
    }
  }

  private subjects(organizationId: string, userId: string): string[] {
    return [`org:${organizationId}`, `user:${userId}`];
  }
}
