import {
  PLUGIN_AUTH_CLIENT,
  PLUGIN_IDENTITY_BINDER,
  PLUGIN_REDIS_CLIENT,
  PLUGIN_REQUEST_CONTEXT,
  type PluginAuthClient,
  type PluginIdentityBinder,
  type PluginRedisClient,
  type PluginRequestContext,
  type PluginVerifiedApiKey,
  type PluginVerifyApiKeyResult,
} from '@hydrahost/plugin-sdk';
import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { getErrorMessage } from '@repo/utils';
import { createHash } from 'crypto';
import type { Request } from 'express';
import { z } from 'zod';

/**
 * Every proxy request inside this window keeps running on an identity Better Auth has not re-verified,
 * so a revoked key, a removed member or a banned user survives it. Kept non-zero only because Grafana
 * fans a dashboard out into dozens of concurrent requests and Better Auth rate-limits uncached verifies.
 */
const CACHE_TTL_SECONDS = 30;
const CACHE_PREFIX = 'api-key-identity';

const CachedApiKeySchema = z.object({
  id: z.string(),
  referenceId: z.string(),
  name: z.string().nullable().optional(),
});

@Injectable()
export class MonitoringApiKeyGuard implements CanActivate {
  private readonly logger = new Logger(MonitoringApiKeyGuard.name);
  private readonly verifiesInFlight = new Map<string, Promise<PluginVerifiedApiKey>>();

  constructor(
    @Inject(PLUGIN_AUTH_CLIENT) private readonly authClient: PluginAuthClient,
    @Inject(PLUGIN_REDIS_CLIENT) private readonly redis: PluginRedisClient,
    @Inject(PLUGIN_IDENTITY_BINDER) private readonly identityBinder: PluginIdentityBinder,
    @Inject(PLUGIN_REQUEST_CONTEXT) private readonly requestContext: PluginRequestContext,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();
    const rawApiKey = readApiKeyHeader(req.headers['x-api-key']);
    if (rawApiKey === undefined) {
      this.logger.warn('Monitoring proxy request missing X-API-KEY header');
      throw new UnauthorizedException();
    }

    const cacheKey = `${CACHE_PREFIX}:${createHash('sha256').update(rawApiKey).digest('hex')}`;
    const cached = await this.readCachedKey(cacheKey);
    if (cached) {
      await this.identityBinder.bindVerifiedApiKey(cached);
      this.logRequest(this.requestContext.organizationId);
      return true;
    }

    const verified = await this.verifyAndCacheOnce(cacheKey, rawApiKey);
    await this.identityBinder.bindVerifiedApiKey(verified);
    this.logRequest(this.requestContext.organizationId);
    return true;
  }

  /**
   * A Grafana dashboard refresh arrives as dozens of parallel requests, so without coalescing every
   * cache expiry would send all of them to Better Auth at once and trip its rate limiter.
   */
  private async verifyAndCacheOnce(cacheKey: string, rawApiKey: string): Promise<PluginVerifiedApiKey> {
    const inFlight = this.verifiesInFlight.get(cacheKey);
    if (inFlight) return inFlight;

    const pending = this.verifyApiKey(rawApiKey).then(async (verified) => {
      await this.redis.set(cacheKey, JSON.stringify(verified), CACHE_TTL_SECONDS);
      return verified;
    });
    this.verifiesInFlight.set(cacheKey, pending);
    try {
      return await pending;
    } finally {
      this.verifiesInFlight.delete(cacheKey);
    }
  }

  private logRequest(organizationId: string): void {
    this.logger.log(`Monitoring proxy: request for organization=${organizationId}`);
  }

  private async readCachedKey(cacheKey: string): Promise<PluginVerifiedApiKey | null> {
    const raw = await this.redis.get(cacheKey);
    if (raw === null) return null;
    try {
      const parsed = CachedApiKeySchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch (error) {
      this.logger.error(getErrorMessage(error));
      return null;
    }
  }

  private async verifyApiKey(rawApiKey: string): Promise<PluginVerifiedApiKey> {
    let result: PluginVerifyApiKeyResult;
    try {
      result = await this.authClient.verifyApiKey(rawApiKey);
    } catch (error) {
      this.logger.error(getErrorMessage(error));
      throw new UnauthorizedException();
    }

    if (!result.valid) {
      if (result.error?.code === 'RATE_LIMITED') {
        this.logger.warn(`Monitoring proxy: API key rate limited: ${result.error.message ?? ''}`);
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            message: 'Too many requests, please try again later.',
            error: 'Rate limit exceeded',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      this.logger.error('Monitoring proxy: invalid API key');
      if (result.error) {
        this.logger.error(getErrorMessage(result.error));
      }
      throw new UnauthorizedException();
    }

    return result.key;
  }
}

function readApiKeyHeader(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string' || header.length === 0) return undefined;
  return header;
}

export { CACHE_PREFIX, CACHE_TTL_SECONDS };
