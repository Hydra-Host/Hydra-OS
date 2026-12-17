import {
  applyDecorators,
  type CanActivate,
  type ExecutionContext,
  Header,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  InternalServerErrorException,
  SetMetadata,
  UseGuards,
} from '@nestjs/common';

import { PLUGIN_RATE_LIMITER, type PluginRateLimiter, type PluginRateLimitPolicy } from './plugin-rate-limiter';

export const PublicRoute = () => SetMetadata('isPublic', true);

/** The marker key of a secret body. The hub sends no `ETag` and never answers 304 for it. @experimental */
export const SECRET_RESPONSE = Symbol.for('@hydrahost/plugin-sdk/SECRET_RESPONSE');

/** Marks a secret body and sets `Cache-Control: private, no-store, no-cache, must-revalidate`. @experimental */
export const SecretResponse = (): MethodDecorator =>
  applyDecorators(
    SetMetadata(SECRET_RESPONSE, true),
    Header('Cache-Control', 'private, no-store, no-cache, must-revalidate'),
  );

export { PLUGIN_OPERATOR_ADMIN_ORG, PluginOperatorGuard, requireOperatorPermission } from './operator-guard';
export { logPluginMutation } from './plugin-mutation-log';
// not in the testing entry: that entry must load without the optional nest peer
export { createManagedTestRequestContext } from './managed-test-request-context';

const RATE_LIMIT_POLICY = Symbol.for('@hydrahost/plugin-sdk/RATE_LIMIT_POLICY');

function isRateLimitPolicy(value: unknown): value is PluginRateLimitPolicy {
  return (
    typeof value === 'object' &&
    value !== null &&
    'name' in value &&
    typeof value.name === 'string' &&
    value.name !== '' &&
    'limit' in value &&
    typeof value.limit === 'number' &&
    Number.isSafeInteger(value.limit) &&
    value.limit > 0 &&
    'windowSeconds' in value &&
    typeof value.windowSeconds === 'number' &&
    Number.isSafeInteger(value.windowSeconds) &&
    value.windowSeconds > 0
  );
}

@Injectable()
export class PluginRateLimitGuard implements CanActivate {
  constructor(@Inject(PLUGIN_RATE_LIMITER) private readonly rateLimiter: PluginRateLimiter) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const policy: unknown = Reflect.getMetadata(RATE_LIMIT_POLICY, context.getHandler());
    if (!isRateLimitPolicy(policy)) {
      throw new InternalServerErrorException('Plugin rate limit policy is invalid');
    }

    const request = context.switchToHttp().getRequest<{ ip?: string }>();
    if (!request.ip) {
      throw new InternalServerErrorException('Plugin rate limit request identity is unavailable');
    }

    const result = await this.rateLimiter.consume({ ...policy, subject: request.ip });
    if (!result.allowed) {
      context
        .switchToHttp()
        .getResponse<{ setHeader(name: string, value: string): void }>()
        .setHeader('Retry-After', String(result.retryAfterSeconds));
      throw new HttpException(
        { statusCode: HttpStatus.TOO_MANY_REQUESTS, message: 'Too many requests, please try again shortly' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }
}

export const PluginRateLimit = (policy: PluginRateLimitPolicy) =>
  applyDecorators(SetMetadata(RATE_LIMIT_POLICY, policy), UseGuards(PluginRateLimitGuard));
