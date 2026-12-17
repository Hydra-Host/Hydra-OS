import { createParamDecorator, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import type { SessionUser } from 'src/common/context/context.service';

export function resolveCurrentSessionUser(request: Request): SessionUser {
  if (!request.user) {
    throw new UnauthorizedException('Session user context is missing');
  }
  return request.user;
}

export const CurrentSessionUser = createParamDecorator((_data: unknown, ctx: ExecutionContext): SessionUser =>
  resolveCurrentSessionUser(ctx.switchToHttp().getRequest<Request>()),
);
