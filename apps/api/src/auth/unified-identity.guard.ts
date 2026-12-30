import { IS_PUBLIC_KEY } from '@hydrahost/plugin-sdk';
import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Reflector } from '@nestjs/core';
import { AuthClient } from '@repo/auth';
import { RbacResolverService } from '@repo/auth/rbac';
import { Request, Response } from 'express';
import { OperatorAudienceService, sessionFactsOf } from 'src/common/authz/operator-audience';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { LoggerService } from 'src/logger/logger.service';
import { NO_PLUGIN_ROUTES, PLUGIN_ROUTE_TABLE, type PluginRouteLookup } from 'src/plugin-host/plugin-route-table';
import { PrismaClient } from 'src/prisma/prisma.client';
import { z } from 'zod';
import { buildApiKeyIdentityContext } from './api-key-identity';
import { AuthRepository } from './auth.repo';
import { IS_SESSION_ONLY_KEY } from './decorators/session-only.decorator';
import { AuthType, IdentityContext } from './identity-context';
import { assertUserNotBanned } from './identity-guards';
import { buildSessionIdentityContext, sessionHostMatches } from './session-identity';

const RATE_LIMIT_ERROR_SCHEMA = z.object({ details: z.object({ tryAgainIn: z.number() }) });

@Injectable()
export class UnifiedIdentityGuard implements CanActivate {
  private readonly suppressExpectedSessionErrors: boolean;

  constructor(
    @Inject('AUTH_CLIENT') private readonly authClient: AuthClient,
    private readonly repo: AuthRepository,
    private readonly prisma: PrismaClient,
    private readonly reflector: Reflector,
    private readonly contextService: ContextService,
    private readonly rbacResolver: RbacResolverService,
    @Inject(OperatorAudienceService)
    private readonly operatorAudience: Pick<
      OperatorAudienceService,
      'isOperatorAudience' | 'resolvesOperatorScope' | 'pinnedStaffOrganizationId' | 'staffRoleQualifies'
    >,
    private readonly configService: ConfigService,
    @Logger(UnifiedIdentityGuard.name) protected readonly logger: LoggerService,
    @Optional() @Inject(PLUGIN_ROUTE_TABLE) private readonly pluginRoutes: PluginRouteLookup = NO_PLUGIN_ROUTES,
  ) {
    this.suppressExpectedSessionErrors = this.configService.get<string>('SUPPRESS_EXPECTED_AUTH_ERRORS') === 'true';
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const audience = this.pluginRoutes.audienceOf(context.getHandler());
    const isPublic =
      audience === undefined
        ? this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [context.getHandler(), context.getClass()])
        : audience === 'public';

    if (isPublic) {
      return true;
    }

    const isSessionOnly = this.reflector.getAllAndOverride<boolean>(IS_SESSION_ONLY_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const req = context.switchToHttp().getRequest() as Request;
    const authType = this.resolveAuthType(req);

    if (isSessionOnly) {
      const session = await this.authClient.api.getSession({
        headers: req.headers as Record<string, string>,
      });
      if (!session) {
        this.logExpectedSessionError('Unable to find valid session');
        throw new UnauthorizedException();
      }
      this.assertSessionHost(session);
      await this.rejectIfBanned(session.user.id);
      // Better Auth marks the name fields required, but the columns stayed nullable — coalesce here so
      // `SessionUser` is not asserting an invariant the database never enforced.
      const sessionUser = {
        id: session.user.id,
        email: session.user.email,
        firstName: session.user.firstName ?? '',
        lastName: session.user.lastName ?? '',
      };
      req.user = sessionUser;
      this.contextService.sessionUser = sessionUser;
      this.contextService.sessionOnlyFacts = sessionFactsOf(session.session);
      this.contextService.currentSession = { id: session.session.id, token: session.session.token };
      return true;
    }

    const identityContext = await (async () => {
      switch (authType) {
        case AuthType.ApiKey:
          return this.createApiKeyBasedIdentityContext(req, context);
        case AuthType.Session:
          return this.createSessionBasedIdentityContext(req);
        default:
          throw new UnauthorizedException();
      }
    })();

    this.contextService.identity = Object.freeze(identityContext);
    // The session arm carries the raw Better Auth user, not the coalesced `SessionUser` the
    // express augmentation declares — write through `unknown` rather than re-shaping it here.
    (req as { user?: unknown }).user =
      identityContext.authType === AuthType.Session ? identityContext.session.user : identityContext.user;

    return true;
  }

  private resolveAuthType(req: Request): AuthType {
    const apiKey = req.headers['x-api-key'] as string;

    if (apiKey) {
      return AuthType.ApiKey;
    }

    return AuthType.Session;
  }

  private async createSessionBasedIdentityContext(req: Request): Promise<IdentityContext> {
    const session = await this.authClient.api.getSession({
      headers: req.headers as Record<string, string>,
    });
    if (!session) {
      this.logExpectedSessionError('Unable to find valid session');
      throw new UnauthorizedException();
    }
    this.assertSessionHost(session);

    return buildSessionIdentityContext(
      session,
      {
        repo: this.repo,
        rbacResolver: this.rbacResolver,
        operatorAudience: this.operatorAudience,
        logger: this.logger,
        logExpectedError: (message) => this.logExpectedSessionError(message),
      },
      { onStaffHost: this.contextService.onStaffHost },
    );
  }

  private assertSessionHost(session: { session: { staffHost?: boolean | null } }): void {
    if (sessionHostMatches(session, this.contextService.onStaffHost)) return;
    this.logExpectedSessionError('Session belongs to the other hostname');
    throw new UnauthorizedException();
  }

  private async rejectIfBanned(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { banned: true, banExpires: true },
    });
    if (user) assertUserNotBanned(user);
  }

  private logExpectedSessionError(message: string): void {
    if (this.suppressExpectedSessionErrors) {
      return;
    }
    this.logger.error(message);
  }

  private retryAfterSeconds(error: unknown): number | undefined {
    const parsed = RATE_LIMIT_ERROR_SCHEMA.safeParse(error);
    return parsed.success ? Math.max(1, Math.ceil(parsed.data.details.tryAgainIn / 1000)) : undefined;
  }

  private async createApiKeyBasedIdentityContext(req: Request, context: ExecutionContext): Promise<IdentityContext> {
    const apiKey = req.headers['x-api-key'] as string;
    if (!apiKey) {
      this.logger.error('No API key provided in headers');
      throw new UnauthorizedException();
    }

    const result = await this.authClient.api.verifyApiKey({
      body: {
        key: apiKey,
      },
    });

    if (!result.valid || result.error) {
      if (result.error?.code === 'RATE_LIMITED') {
        this.logger.warn(`API key rate limited: ${result.error.message}`);
        const retryAfter = this.retryAfterSeconds(result.error);
        if (retryAfter !== undefined) {
          const response = context.switchToHttp().getResponse<Response>();
          response.setHeader('Retry-After', String(retryAfter));
          response.setHeader('X-Retry-After', String(retryAfter));
        }
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            message: 'Too many requests, please try again later.',
            error: 'Rate limit exceeded',
            ...(retryAfter !== undefined && { retryAfter }),
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      this.logger.error('Invalid API Key');
      const errorMessage = result.error ? `${result.error.code} ${result.error.message}` : 'No error message provided';
      this.logger.error(errorMessage);
      throw new UnauthorizedException();
    }

    const key = result.key;
    if (!key?.id || !key.referenceId) {
      this.logger.error('API key verification returned no key object');
      throw new UnauthorizedException();
    }

    return buildApiKeyIdentityContext(
      { id: key.id, referenceId: key.referenceId, name: key.name },
      {
        prisma: this.prisma,
        repo: this.repo,
        rbacResolver: this.rbacResolver,
        operatorAudience: this.operatorAudience,
        logger: this.logger,
      },
      { onStaffHost: this.contextService.onStaffHost },
    );
  }
}
