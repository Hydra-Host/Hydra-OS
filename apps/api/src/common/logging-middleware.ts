import { Injectable, NestMiddleware } from '@nestjs/common';
import { NextFunction, Request, Response } from 'express';
import { actorUserId, type IdentityContext } from 'src/auth/identity-context';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { HUB_READINESS_PATH } from 'src/common/hub-readiness.service';
import { LoggerService } from 'src/logger/logger.service';

// The hub deploy job sets this user agent on the Traefik health check of hydraos-probe
export const HUB_PROBE_USER_AGENT = 'hydraos-probe-healthcheck';

const LIVENESS_PROBERS = new RegExp(`Azure Traffic Manager|Nomad/|${HUB_PROBE_USER_AGENT}`, 'i');

const ACCESS_MARKER = ' access=';

function accessSuffix(req: Request, identity: IdentityContext | undefined): string {
  const fields: Record<string, string> = {};
  if (identity) {
    fields.userId = actorUserId(identity);
    fields.organizationId = identity.organizationId;
    fields.authType = identity.authType;
  }
  const cfConnectingIp = req.get('CF-Connecting-IP');
  if (cfConnectingIp) fields.cfConnectingIp = cfConnectingIp;
  const cfBotScore = req.get('CF-Bot-Score');
  if (cfBotScore) fields.cfBotScore = cfBotScore;
  const cfVerifiedBot = req.get('CF-Verified-Bot');
  if (cfVerifiedBot) fields.cfVerifiedBot = cfVerifiedBot;
  return `${ACCESS_MARKER}${JSON.stringify(fields)}`;
}

@Injectable()
export class LoggingMiddleware implements NestMiddleware {
  constructor(
    @Logger(LoggingMiddleware.name) private readonly logger: LoggerService,
    private readonly contextService: ContextService,
  ) {}

  use(req: Request, res: Response, next: NextFunction) {
    const { ip, method, originalUrl } = req;
    const userAgent = req.get('user-agent') || '';
    const requestId = req['requestId'];

    const isLoopback = ip === '::1' || ip === '127.0.0.1' || ip === '::ffff:127.0.0.1';
    const path = originalUrl.split('?')[0];
    if (path === '/healthcheck' && (LIVENESS_PROBERS.test(userAgent) || isLoopback)) {
      return next();
    }
    // the load balancer probe has no fixed user agent, and the readiness service logs each change of state itself
    if (path === HUB_READINESS_PATH) {
      return next();
    }

    const writeAccessLine = this.contextService.bindStore(() => {
      const { statusCode } = res;
      const contentLength = res.get('content-length');
      const suffix = accessSuffix(req, this.contextService.identity);
      this.logger.log(
        `${method} ${originalUrl} ${statusCode} ${contentLength} - ${userAgent} ${ip} - RequestID: ${requestId}${suffix}`,
      );
    });

    res.on('finish', writeAccessLine);

    next();
  }
}
