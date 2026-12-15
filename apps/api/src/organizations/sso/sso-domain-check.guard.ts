import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import type { Redis } from 'ioredis';
import { Logger } from 'src/common/decorators/logger.decorator';
import { REDIS_CLIENT } from 'src/common/redis';
import { consumeFixedWindowBudget } from 'src/common/redis/fixed-window-budget';
import { LoggerService } from 'src/logger/logger.service';
import {
  SSO_DOMAIN_CHECK_MAX_REQUESTS,
  SSO_DOMAIN_CHECK_WINDOW_SECONDS,
  shouldSkipSsoDomainCheckThrottle,
} from './sso-domain-check.throttle';

@Injectable()
export class SsoDomainCheckThrottleGuard implements CanActivate {
  constructor(
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Logger(SsoDomainCheckThrottleGuard.name) private readonly logger: LoggerService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (shouldSkipSsoDomainCheckThrottle()) return true;
    const request = context.switchToHttp().getRequest<Request>();
    const key = `sso-domain-check:${request.ip ?? 'unknown'}`;
    return consumeFixedWindowBudget(this.redis, this.logger, {
      key,
      max: SSO_DOMAIN_CHECK_MAX_REQUESTS,
      windowSeconds: SSO_DOMAIN_CHECK_WINDOW_SECONDS,
      logTag: 'sso-domain-check',
    });
  }
}
