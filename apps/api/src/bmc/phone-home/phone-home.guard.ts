import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { throttleClientIp } from '@repo/utils/trust-proxy';
import type { Request } from 'express';
import type { Redis } from 'ioredis';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { ThrottlerException } from 'src/common/errors/throttler.exception';
import { resolveAuthBypassPolicy } from 'src/common/local-simulation';
import { REDIS_CLIENT } from 'src/common/redis';
import { readHeaderValue, routeTemplate } from 'src/device-tokens/bearer-token.utils';
import { DeviceTokensService } from 'src/device-tokens/device-tokens.service';
import { LoggerService } from 'src/logger/logger.service';

import { authenticatePhoneHomeBearer } from './phone-home-bearer';
import { isOverAuthFailureBudget, recordAuthFailure } from './phone-home-throttle';

export interface PhoneHomeRequest extends Request {
  phoneHome: {
    deviceId: string;
  };
}

@Injectable()
export class PhoneHomeGuard implements CanActivate {
  constructor(
    private readonly deviceTokensService: DeviceTokensService,
    private readonly contextService: ContextService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    @Logger(PhoneHomeGuard.name) private readonly logger: LoggerService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<PhoneHomeRequest>();

    // The token is checked first, so a valid device passes however many failures share its IP (a NAT'd zone has one IP).
    // Only failed auth counts; over budget, a failure gets 429 and no audit row. No IP means no budget, never a shared one.
    const throttleIp = resolveAuthBypassPolicy().relaxRateLimit ? undefined : throttleClientIp(request, process.env);
    const overBudget = throttleIp ? await isOverAuthFailureBudget(this.redis, this.logger, throttleIp) : false;

    let deviceIdentity;
    try {
      deviceIdentity = await authenticatePhoneHomeBearer(this.deviceTokensService, this.contextService, {
        authorization: request.headers?.authorization,
        ip: request.ip,
        userAgent: readHeaderValue(request.headers?.['user-agent']),
        route: routeTemplate(request),
        skipFailureAudit: overBudget,
      });
    } catch (error) {
      if (throttleIp && error instanceof UnauthorizedException) {
        if (overBudget) throw new ThrottlerException();
        await recordAuthFailure(this.redis, this.logger, throttleIp);
      }
      throw error;
    }

    request.phoneHome = {
      deviceId: deviceIdentity.deviceId,
    };

    return true;
  }
}
