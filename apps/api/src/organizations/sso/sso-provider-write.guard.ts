import { CanActivate, Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { REDIS_CLIENT } from 'src/common/redis';
import { consumeFixedWindowBudget } from 'src/common/redis/fixed-window-budget';
import { LoggerService } from 'src/logger/logger.service';
import { shouldSkipSsoThrottles } from './sso-domain-check.throttle';

export const SSO_PROVIDER_WRITE_WINDOW_SECONDS = 60 * 60;
export const SSO_PROVIDER_WRITE_MAX_REQUESTS = 30;

/** Bounds the saves and the connection tests of a provider for the organization and for the caller. */
@Injectable()
export class SsoProviderWriteThrottleGuard implements CanActivate {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly contextService: ContextService,
    @Logger(SsoProviderWriteThrottleGuard.name) private readonly logger: LoggerService,
  ) {}

  async canActivate(): Promise<boolean> {
    if (shouldSkipSsoThrottles()) return true;
    const subjects = [`org:${this.contextService.organizationId}`, `user:${this.contextService.userId}`];
    for (const subject of subjects) {
      await consumeFixedWindowBudget(this.redis, this.logger, {
        key: `sso-provider-write:${subject}`,
        max: SSO_PROVIDER_WRITE_MAX_REQUESTS,
        windowSeconds: SSO_PROVIDER_WRITE_WINDOW_SECONDS,
        logTag: 'sso-provider-write',
      });
    }
    return true;
  }
}
