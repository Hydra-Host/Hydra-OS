import { Inject, type InjectionToken, Logger, Module, type OnModuleDestroy } from '@nestjs/common';
import {
  createAuthClient,
  type EmailVerificationOtpType,
  LOCAL_DEV_TRUSTED_ORIGINS,
  type PasswordResetEvent,
  type SecondaryStorage,
  type SignInEvent,
} from '@repo/auth';
import { RequestSource } from '@repo/database';
import { createGuardedSsoOidcDiscovery, type SsoOidcDiscovery } from '@repo/sso';
import { ContextModule } from 'src/common/context/context.module';
import { ContextService } from 'src/common/context/context.service';
import { egressDenyListWarning } from 'src/common/egress/egress-policy';
import { getErrorMessage } from 'src/common/error-utils';
import { BYPASS_MIN_PASSWORD_LENGTH, resolveAuthBypassPolicy } from 'src/common/local-simulation';
import { STAFF_HOST, type StaffHost } from 'src/common/staff-host';
import { EmailQueueService } from 'src/email/email-queue.service';
import { EmailModule } from 'src/email/email.module';
import { EmailService } from 'src/email/email.service';
import {
  OTP_OUTBOUND_EMAIL_JOB_OPTIONS,
  PASSWORD_RESET_OUTBOUND_EMAIL_JOB_OPTIONS,
} from 'src/email/outbound-email.types';
import { EventLogService } from 'src/event-log/event-log.service';
import type { EventLogWrite } from 'src/event-log/event-log.types';
import { MembershipCoreModule } from 'src/organizations/membership-core.module';
import { OrganizationSsoRepositoryModule } from 'src/organizations/sso/organization-sso-repository.module';
import { OrganizationSsoRepository } from 'src/organizations/sso/organization-sso.repository';
import { SsoClaimRules } from 'src/organizations/sso/sso-claim-rules';
import { SsoRoleMappingModule } from 'src/organizations/sso/sso-role-mapping.module';
import { PrismaModule } from 'src/prisma';
import { PrismaClient } from 'src/prisma/prisma.client';
import { AuthRepository } from './auth.repo';
import { EmailDomainPolicyModule } from './email-domain-policy.module';
import { EmailDomainPolicyService } from './email-domain-policy.service';
import { actorUserId } from './identity-context';
import { createRedisSecondaryStorage, type RedisSecondaryStorageHandle } from './redis-secondary-storage';
import {
  createSsoEgressGuard,
  outsideSsoEgressScope,
  resolveSsoEgressPolicy,
  SSO_EGRESS_GUARD,
  type SsoEgressGuard,
} from './sso-egress/sso-egress-guard';
import { SsoProvisioningService } from './sso-provisioning.service';
import { getSsoSecretPepper } from './sso-secret-pepper';

const AUTH_SESSION_CACHE_HANDLE = 'AUTH_SESSION_CACHE_HANDLE';

/** Re-provides the session cache under a second token so a scoped module can re-export it under 'AUTH_SESSION_CACHE' without exporting AUTH_CLIENT. */
export const AUTH_SESSION_CACHE_SOURCE = 'AUTH_SESSION_CACHE_SOURCE';

// BASE_URL is the API origin, so better-auth roots the emailed link and its relative callback there; WEB_BASE_URL is where a person can actually open them.
export function toWebOriginResetLink(url: string, env: NodeJS.ProcessEnv = process.env): string {
  const webBaseUrl = env.WEB_BASE_URL?.trim();
  if (!webBaseUrl) return url;
  try {
    const webOrigin = new URL(webBaseUrl).origin;
    const link = new URL(url);
    const callbackUrl = link.searchParams.get('callbackURL');
    if (callbackUrl) link.searchParams.set('callbackURL', new URL(callbackUrl, webOrigin).href);
    return new URL(`${link.pathname}${link.search}${link.hash}`, webOrigin).href;
  } catch {
    return url;
  }
}

const authClientModuleLogger = new Logger('AuthClientModule');

const expiresAtUtc = (expiresIn: number) => new Date(Date.now() + expiresIn * 1000).toUTCString();

// The OTP callback only hands the plugin the address; the greeting name and human-readable expiry
// are looked up/derived here. Extracted so both can be tested without booting better-auth.
type AuthEmailQueue = Pick<EmailQueueService, 'enqueue'>;

export function buildSendVerificationOtp(prismaClient: PrismaClient, emailQueue: AuthEmailQueue) {
  return async ({
    email,
    otp,
    type,
    expiresIn,
  }: {
    email: string;
    otp: string;
    type: EmailVerificationOtpType;
    expiresIn: number;
  }) => {
    // Only email-verification is generated today; skip loudly if a future flow routes another type here
    // through the plugin's single callback, so it can't silently send a mis-themed verification email.
    if (type !== 'email-verification') {
      authClientModuleLogger.warn(`ignoring unsupported OTP type '${type}'; no email template is wired for it`);
      return;
    }
    const user = await prismaClient.user.findUnique({ where: { email }, select: { firstName: true } });
    await emailQueue.enqueue(
      {
        kind: 'emailVerification',
        email,
        code: otp,
        firstName: user?.firstName || 'there',
        expirationDate: expiresAtUtc(expiresIn),
      },
      OTP_OUTBOUND_EMAIL_JOB_OPTIONS,
    );
  };
}

export function buildSendExistingAccountNotice(emailQueue: AuthEmailQueue) {
  return async ({ user }: { user: { email: string; name: string } }) => {
    await emailQueue.enqueue({
      kind: 'existingAccountSignUp',
      email: user.email,
      firstName: user.name?.split(' ')[0] || 'there',
    });
  };
}

export function buildSendResetPassword(emailQueue: AuthEmailQueue, env: NodeJS.ProcessEnv = process.env) {
  return async ({ user, url }: { user: { email: string; name: string }; url: string }) => {
    await emailQueue.enqueue(
      {
        kind: 'passwordReset',
        email: user.email,
        firstName: user.name?.split(' ')[0] || 'there',
        url: toWebOriginResetLink(url, env),
      },
      PASSWORD_RESET_OUTBOUND_EMAIL_JOB_OPTIONS,
    );
  };
}

// The auth library refuses a listed address before it makes a code; this second check keeps the hub from relaying mail if that ever regresses.
export function buildSendSignUpCode(
  emailQueue: AuthEmailQueue,
  recipients?: Pick<EmailDomainPolicyService, 'isAllowed'>,
) {
  return async ({ email, code, expiresIn }: { email: string; code: string; expiresIn: number }) => {
    if (recipients && !recipients.isAllowed(email)) {
      authClientModuleLogger.warn('withheld a sign-up code from an address the email domain policy refuses');
      return;
    }
    await emailQueue.enqueue(
      {
        kind: 'signUpCode',
        email,
        code,
        expirationDate: expiresAtUtc(expiresIn),
      },
      OTP_OUTBOUND_EMAIL_JOB_OPTIONS,
    );
  };
}

export function isUnverifiedSignUpAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AUTH_ALLOW_UNVERIFIED_SIGNUP === 'true';
}

function authEventBase(contextService: ContextService) {
  return {
    tier: 'EVIDENCE',
    durability: 'BEST_EFFORT',
    actorType: RequestSource.UI,
    apiKeyId: null,
    apiKeyLabel: null,
    ...contextService.requestFields(),
    requestId: contextService.requestId ?? null,
  } satisfies Partial<EventLogWrite>;
}

type SignInSsoProviders = Pick<
  OrganizationSsoRepository,
  'findStrictByBreakGlassUser' | 'findOrganizationIdOfProvider'
>;

/** Best-effort, so a logging failure never fails a sign-in. An SSO row goes to the provider's organization: the
 *  session may start in another one. A break-glass row goes to each strict provider's organization. */
export function buildOnSignIn(
  eventLog: EventLogService,
  contextService: ContextService,
  ssoProviders: SignInSsoProviders,
) {
  return async (event: SignInEvent): Promise<void> => {
    const shared = {
      ...authEventBase(contextService),
      actorId: event.userId,
      actorLabel: event.email,
      targetLabel: event.email,
      outcome: 'SUCCEEDED',
      metadata: {
        mechanism: event.mechanism,
        twoFactorVerified: event.twoFactorVerified,
        ...(event.ssoProviderId ? { ssoProviderId: event.ssoProviderId } : {}),
      },
    } satisfies Partial<EventLogWrite>;

    const organizationId = await resolveSignInOrganizationId(event, ssoProviders, shared.requestId);
    if (organizationId) {
      await eventLog.recordBestEffort({
        ...shared,
        organizationId,
        resource: 'session',
        action: 'signed-in',
        actionKey: 'session.signed-in',
        targetId: event.userId,
      });
    }

    if (event.mechanism !== 'password') return;

    try {
      for (const provider of await ssoProviders.findStrictByBreakGlassUser(event.userId)) {
        await eventLog.recordBestEffort({
          ...shared,
          organizationId: provider.organizationId,
          resource: 'sso-provider',
          action: 'break-glass-signed-in',
          actionKey: 'sso-provider.break-glass-signed-in',
          targetId: provider.providerId,
        });
        authClientModuleLogger.warn(
          `Break-glass sign-in user=${event.userId} provider=${provider.providerId} org=${provider.organizationId} requestId=${shared.requestId ?? 'none'}`,
        );
      }
    } catch (error) {
      authClientModuleLogger.error(
        `Failed to record a break-glass sign-in user=${event.userId} requestId=${shared.requestId ?? 'none'}: ${getErrorMessage(error)}`,
      );
    }
  };
}

async function resolveSignInOrganizationId(
  event: SignInEvent,
  ssoProviders: Pick<SignInSsoProviders, 'findOrganizationIdOfProvider'>,
  requestId: string | null,
): Promise<string | null> {
  if (event.mechanism !== 'sso' || !event.ssoProviderId) return event.organizationId;
  try {
    return (await ssoProviders.findOrganizationIdOfProvider(event.ssoProviderId)) ?? event.organizationId;
  } catch (error) {
    authClientModuleLogger.error(
      `Failed to read the organization of sso provider=${event.ssoProviderId} user=${event.userId} requestId=${requestId ?? 'none'}: ${getErrorMessage(error)}`,
    );
    return event.organizationId;
  }
}

async function recordPasswordResetEvent(
  eventLog: EventLogService,
  contextService: ContextService,
  event: PasswordResetEvent,
  action: 'password-reset-requested' | 'password-reset-completed',
): Promise<void> {
  const base = authEventBase(contextService);
  const actedByUser = action === 'password-reset-completed';
  if (!event.organizationId) {
    authClientModuleLogger.warn(
      `User ${action} user=${event.userId} has no organization to record it in requestId=${base.requestId ?? 'none'}`,
    );
    return;
  }
  await eventLog.recordBestEffort({
    ...base,
    organizationId: event.organizationId,
    resource: 'user',
    action,
    actionKey: `user.${action}`,
    actorId: actedByUser ? event.userId : null,
    actorLabel: actedByUser ? event.email : null,
    targetId: event.userId,
    targetLabel: event.email,
    outcome: 'SUCCEEDED',
  });
}

/** The actor stays empty: whoever asked for the link is unknown, so the account is the target. */
export function buildOnPasswordResetRequested(eventLog: EventLogService, contextService: ContextService) {
  return (event: PasswordResetEvent) =>
    recordPasswordResetEvent(eventLog, contextService, event, 'password-reset-requested');
}

/** Redeeming the reset token proves control of the account, so the user is the actor. */
export function buildOnPasswordResetCompleted(eventLog: EventLogService, contextService: ContextService) {
  return (event: PasswordResetEvent) =>
    recordPasswordResetEvent(eventLog, contextService, event, 'password-reset-completed');
}

function deriveConfiguredOrigins(env: NodeJS.ProcessEnv): string[] {
  const origins: string[] = [];

  for (const candidate of [env.BASE_URL?.trim(), env.WEB_BASE_URL?.trim()]) {
    if (!candidate) continue;
    try {
      origins.push(new URL(candidate).origin);
    } catch {
      origins.push(candidate);
    }
  }

  origins.push(
    ...(env.BETTER_AUTH_TRUSTED_ORIGINS ?? '')
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  );

  return origins;
}

// localhost is the value for a hub with no configured origin only, the rule of the CORS setup
export function deriveTrustedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = [...new Set(deriveConfiguredOrigins(env))];
  return configured.length > 0 ? configured : [...LOCAL_DEV_TRUSTED_ORIGINS];
}

export function deriveSsoDiscoveryTrustedOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(deriveConfiguredOrigins(env))];
}

// one entry for each parameter of buildAuthClient, in the same order
const AUTH_CLIENT_INJECT_TOKENS = [
  PrismaClient,
  EmailService,
  EmailQueueService,
  'AUTH_SESSION_CACHE',
  SsoProvisioningService,
  EventLogService,
  ContextService,
  OrganizationSsoRepository,
  STAFF_HOST,
  EmailDomainPolicyService,
  SsoClaimRules,
] as const satisfies readonly InjectionToken[];

// tsc fails here when a parameter of buildAuthClient has no token
AUTH_CLIENT_INJECT_TOKENS.length satisfies Required<Parameters<typeof buildAuthClient>>['length'];

export const AUTH_CLIENT_INJECT: InjectionToken[] = [...AUTH_CLIENT_INJECT_TOKENS];

export function buildEmailDomainPolicyOptions(
  policy: Pick<EmailDomainPolicyService, 'evaluate' | 'report' | 'isOperatorSsoProvider'>,
) {
  return {
    emailDomainPolicy: { evaluate: (email: unknown) => policy.evaluate(email) },
    onEmailRejected: (event: Parameters<EmailDomainPolicyService['report']>[0]) => policy.report(event),
    // Staff sign in through the operator organization's own identity provider, which the operator controls.
    isEmailPolicyExemptSsoProvider: (providerId: string) => policy.isOperatorSsoProvider(providerId),
  };
}

export function buildAuthClient(
  prismaClient: PrismaClient,
  emailService: { canDeliver: EmailService['canDeliver'] },
  emailQueue: AuthEmailQueue,
  sessionCache: SecondaryStorage | null,
  ssoProvisioning: Pick<SsoProvisioningService, 'provision'>,
  eventLogService: EventLogService,
  contextService: ContextService,
  ssoProviders: SignInSsoProviders,
  staffHost: StaffHost | null = null,
  emailDomainPolicy: Pick<
    EmailDomainPolicyService,
    'evaluate' | 'report' | 'isAllowed' | 'isOperatorSsoProvider'
  > | null = null,
  ssoClaimRules: Pick<SsoClaimRules, 'refusalFor'> | null = null,
) {
  const bypass = resolveAuthBypassPolicy();
  const allowUnverifiedSignUp = isUnverifiedSignUpAllowed();
  if (allowUnverifiedSignUp) {
    authClientModuleLogger.warn(
      'AUTH_ALLOW_UNVERIFIED_SIGNUP is true: password sign-up creates accounts without proving email ownership, and the email-verification gate at password sign-in is disabled, including for existing unverified accounts.',
    );
  } else if (!emailService.canDeliver() && !bypass.relaxEmailVerification) {
    authClientModuleLogger.warn(
      'Email delivery is unavailable (no transport configured, or IS_LOCAL=true without EMAIL_LOCAL_DELIVERY=true) and AUTH_ALLOW_UNVERIFIED_SIGNUP is not true: password sign-up is disabled.',
    );
  }
  return createAuthClient({
    prismaClient,
    secondaryStorage: sessionCache ?? undefined,
    relaxOrigins: bypass.relaxOrigins,
    trustedOrigins: deriveTrustedOrigins(),
    minPasswordLength: bypass.relaxPasswordPolicy ? BYPASS_MIN_PASSWORD_LENGTH : undefined,
    relaxBreachCheck: bypass.relaxPasswordPolicy,
    relaxEmailVerification: bypass.relaxEmailVerification,
    allowUnverifiedSignUp,
    isEmailDeliveryAvailable: () => emailService.canDeliver(),
    sendSignUpCode: buildSendSignUpCode(emailQueue, emailDomainPolicy ?? undefined),
    relaxRateLimit: bypass.relaxRateLimit,
    ssoSecretPepper: getSsoSecretPepper(),
    ssoProvisionUser: (data) => ssoProvisioning.provision(data),
    sendResetPassword: buildSendResetPassword(emailQueue),
    sendExistingAccountNotice: buildSendExistingAccountNotice(emailQueue),
    sendVerificationOtp: buildSendVerificationOtp(prismaClient, emailQueue),
    onSignIn: buildOnSignIn(eventLogService, contextService, ssoProviders),
    onPasswordResetRequested: buildOnPasswordResetRequested(eventLogService, contextService),
    onPasswordResetCompleted: buildOnPasswordResetCompleted(eventLogService, contextService),
    ...(ssoClaimRules
      ? {
          isSsoClaimRefused: async (claim) => {
            const refusal = await ssoClaimRules.refusalFor(claim);
            if (refusal) {
              authClientModuleLogger.warn(
                `SSO sign-in refused: provider=${claim.providerId} org=${claim.organizationId} holds a claim that is reserved (${refusal}) requestId=${contextService.requestId ?? 'none'}`,
              );
            }
            return refusal !== null;
          },
        }
      : {}),
    ...(emailDomainPolicy ? buildEmailDomainPolicyOptions(emailDomainPolicy) : {}),
    // hub code that the plugin calls back makes its own requests: they are no requests to an identity provider
    wrapHostCallback: outsideSsoEgressScope,
    staffHost:
      staffHost === null
        ? undefined
        : {
            host: staffHost.host,
            protocol: staffHost.protocol,
            fallbackBaseUrl: staffHost.customerBaseUrl,
            isStaffHostRequest: () => contextService.onStaffHost,
          },
  });
}

@Module({
  imports: [
    PrismaModule,
    ContextModule,
    EmailModule,
    EmailDomainPolicyModule,
    MembershipCoreModule,
    SsoRoleMappingModule,
    OrganizationSsoRepositoryModule,
  ],
  providers: [
    AuthRepository,
    SsoProvisioningService,
    {
      provide: AUTH_SESSION_CACHE_HANDLE,
      useFactory: (): RedisSecondaryStorageHandle | null => createRedisSecondaryStorage() ?? null,
    },
    {
      provide: 'AUTH_SESSION_CACHE',
      useFactory: (handle: RedisSecondaryStorageHandle | null): SecondaryStorage | null => handle?.storage ?? null,
      inject: [AUTH_SESSION_CACHE_HANDLE],
    },
    { provide: AUTH_SESSION_CACHE_SOURCE, useExisting: 'AUTH_SESSION_CACHE' },
    {
      provide: 'AUTH_CLIENT',
      useFactory: buildAuthClient,
      inject: AUTH_CLIENT_INJECT,
    },
    {
      provide: SSO_EGRESS_GUARD,
      useFactory: (contextService: ContextService): SsoEgressGuard => {
        const denyListWarning = egressDenyListWarning(process.env);
        if (denyListWarning) authClientModuleLogger.warn(denyListWarning);
        return createSsoEgressGuard({
          policy: resolveSsoEgressPolicy(process.env, {
            trustedOrigins: deriveSsoDiscoveryTrustedOrigins(),
            allowAll: resolveAuthBypassPolicy().relaxOrigins,
          }),
          logger: authClientModuleLogger,
          describeActor: () => {
            const identity = contextService.identity;
            return `org=${contextService.organizationIdOrUndefined ?? 'none'} user=${identity ? actorUserId(identity) : 'none'} requestId=${contextService.requestId ?? 'none'}`;
          },
        });
      },
      inject: [ContextService],
    },
    {
      provide: 'SSO_OIDC_DISCOVERY',
      useFactory: (guard: SsoEgressGuard): SsoOidcDiscovery => createGuardedSsoOidcDiscovery(guard),
      inject: [SSO_EGRESS_GUARD],
    },
  ],
  exports: [
    'AUTH_CLIENT',
    'AUTH_SESSION_CACHE',
    AUTH_SESSION_CACHE_SOURCE,
    'SSO_OIDC_DISCOVERY',
    SSO_EGRESS_GUARD,
    AuthRepository,
  ],
})
export class AuthClientModule implements OnModuleDestroy {
  constructor(
    @Inject(AUTH_SESSION_CACHE_HANDLE)
    private readonly sessionCacheHandle: RedisSecondaryStorageHandle | null,
  ) {}

  async onModuleDestroy() {
    await this.sessionCacheHandle?.close();
  }
}
