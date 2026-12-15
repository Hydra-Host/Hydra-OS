import { CanActivate, Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { REDIS_CLIENT } from 'src/common/redis';
import { consumeFixedWindowBudget } from 'src/common/redis/fixed-window-budget';
import { LoggerService } from 'src/logger/logger.service';
import { shouldSkipSsoDomainCheckThrottle } from './sso-domain-check.throttle';

export const SSO_VERIFY_DOMAIN_WINDOW_SECONDS = 60;
export const SSO_VERIFY_DOMAIN_MAX_REQUESTS = 6;

/** Each verify triggers an outbound DNS lookup, so the budget is per organization rather than per caller. */
@Injectable()
export class SsoVerifyDomainThrottleGuard implements CanActivate {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly contextService: ContextService,
    @Logger(SsoVerifyDomainThrottleGuard.name) private readonly logger: LoggerService,
  ) {}

  async canActivate(): Promise<boolean> {
    if (shouldSkipSsoDomainCheckThrottle()) return true;
    const key = `sso-verify-domain:${this.contextService.organizationId}`;
    return consumeFixedWindowBudget(this.redis, this.logger, {
      key,
      max: SSO_VERIFY_DOMAIN_MAX_REQUESTS,
      windowSeconds: SSO_VERIFY_DOMAIN_WINDOW_SECONDS,
      logTag: 'sso-verify-domain',
    });
  }
}
