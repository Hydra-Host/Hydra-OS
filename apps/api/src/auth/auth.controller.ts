import { All, Controller, ForbiddenException, Inject, Post, Req, Res, UseGuards } from '@nestjs/common';
import { API_PREFIX } from '@repo/api-client';
import { INTERNAL_CLIENT_IP_HEADER, REPLACED_SSO_MANAGEMENT_PATHS, type AuthClient } from '@repo/auth';
import { sleep } from '@repo/utils';
import type { Request, Response } from 'express';
import { Public } from './decorators/public.decorator';
import { CanonicalAuthPathGuard } from './guards/canonical-auth-path.guard';
import { toPathBoundNodeHandler } from './path-bound-auth-handler';
import { isSsoIdentityProviderRoute, SSO_EGRESS_GUARD, type SsoEgressGuard } from './sso-egress/sso-egress-guard';

@Controller(`${API_PREFIX.slice(1)}/auth`)
@Public()
// on the class so no handler, and no route order, can reach the library with a path it would rewrite
@UseGuards(CanonicalAuthPathGuard)
export class AuthController {
  constructor(
    @Inject('AUTH_CLIENT') private readonly authClient: AuthClient,
    @Inject(SSO_EGRESS_GUARD) private readonly ssoEgress: SsoEgressGuard,
  ) {}

  // Overwrite the internal client-IP header with req.ip so Better Auth's rate limiter keys on a non-spoofable IP.
  private stampClientIp(req: Request): void {
    delete req.headers[INTERNAL_CLIENT_IP_HEADER];
    if (req.ip) req.headers[INTERNAL_CLIENT_IP_HEADER] = req.ip;
  }

  @Post('request-password-reset')
  async handleRequestPasswordReset(@Req() req: Request, @Res() res: Response) {
    this.stampClientIp(req);
    const MINIMUM_RESPONSE_MS = 500;
    const start = Date.now();

    const authClient = this.authClient;
    const handler = toPathBoundNodeHandler(async (webRequest) => {
      const webResponse = await authClient.handler(webRequest);

      const elapsed = Date.now() - start;
      if (elapsed < MINIMUM_RESPONSE_MS) {
        await sleep(MINIMUM_RESPONSE_MS - elapsed);
      }

      return webResponse;
    });
    return handler(req, res);
  }

  @All('organization/*path')
  blockBuiltInOrganizationEndpoints(): never {
    throw new ForbiddenException(
      'Better Auth built-in organization endpoints are disabled; use the /organizations REST API',
    );
  }

  @All('api-key/*path')
  blockBuiltInApiKeyEndpoints(): never {
    throw new ForbiddenException('Better Auth built-in api-key endpoints are disabled; use /organizations/api-keys');
  }

  @All(REPLACED_SSO_MANAGEMENT_PATHS.map((path) => path.slice(1)))
  blockBuiltInSsoManagementEndpoints(): never {
    throw new ForbiddenException(
      'Better Auth built-in SSO registration endpoints are disabled; use the /organizations/sso-provider REST API',
    );
  }

  @All('*path')
  async handleAuth(@Req() req: Request, @Res() res: Response) {
    this.stampClientIp(req);
    const { authClient, ssoEgress } = this;
    // on these routes the library calls endpoints that an organization chose
    const handler = toPathBoundNodeHandler((webRequest) =>
      isSsoIdentityProviderRoute(webRequest.url)
        ? ssoEgress.run('sign-in', () => authClient.handler(webRequest))
        : authClient.handler(webRequest),
    );
    return handler(req, res);
  }
}
