import { apiKey } from '@better-auth/api-key';
import { sso } from '@better-auth/sso';
import {
  API_KEY_MAX_EXPIRES_IN_DAYS,
  API_KEY_MIN_EXPIRES_IN_DAYS,
  API_PREFIX,
  SSO_CALLBACK_PATH,
} from '@repo/api-client';
import { PrismaClient } from '@repo/database';
import {
  createSsoProvisionUserAdapter,
  withSsoClientSecretDecryption,
  type SsoClaimRefusedCheck,
  type SsoProvisionUser,
} from '@repo/sso';
import { betterAuth, type BetterAuthPlugin } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { emailOTP, organization, twoFactor } from 'better-auth/plugins';

import {
  prismaActiveOrganizationSource,
  readActiveOrganizationId,
  resolveActiveOrganizationId,
} from './active-organization.ts';
import { API_KEY_PREFIX, API_KEY_RATE_LIMIT_MAX, API_KEY_RATE_LIMIT_WINDOW_MS } from './api-key-options.ts';
import {
  runAccountCreateBeforeHook,
  runBeforeHook,
  runUserUpdateBeforeHook,
  sharedCallbackProviderIds,
} from './before-hooks.ts';
import { createEmailGate, type EmailRejectedEvent } from './email-domain-gate.ts';
import type { EmailDomainPolicy } from './email-domain-policy.ts';
import { hostOnlyCookieOptions } from './host-only-cookies.ts';
import { deriveUserName } from './name.ts';
import { revokeOtherSessionsOnPasswordChange } from './password-change-session-revocation.ts';
import { breachedPasswordCheck, MIN_PASSWORD_LENGTH } from './password-policy.ts';
import { createPasswordResetEvents, type PasswordResetEvent } from './password-reset-events.ts';
import { comparePassword, hashPassword } from './password.ts';
import { emailOtpDisabledPaths, httpEndpointPaths, REPLACED_SSO_MANAGEMENT_PATHS } from './replaced-built-in-routes.ts';
import { resolveSessionSsoProviderId } from './session-provenance.ts';
import { endStoredSessionsOnRevoke } from './session-revocation.ts';
import { isRefusedSsoProvisioning, signInEventLogging, type SignInEvent } from './sign-in-events.ts';
import { MAX_PASSWORD_LENGTH } from './sign-up-schemas.ts';
import { signUpVerification } from './sign-up-verification.ts';

export {
  API_KEY_REVOKED_ACTION,
  apiKeyRevocationDetail,
  mintApiKeyWithOrgScope,
  revokeApiKeyWithFallback,
} from './api-key-mint.ts';
export { hostOnlyCookieOptions } from './host-only-cookies.ts';
export type { HostOnlyCookieInput, HostOnlyCookieOptions } from './host-only-cookies.ts';
export {
  checkStaffApiKeyExpiresIn,
  STAFF_API_KEY_BACKFILL_DAYS,
  STAFF_API_KEY_DEFAULT_MAX_DAYS,
  STAFF_API_KEY_MAX_DAYS_ENV,
  staffApiKeyMaxDays,
} from './staff-api-key-policy.ts';
export type { StaffApiKeyExpiry } from './staff-api-key-policy.ts';
export { defaultKeyHasher as storedApiKeyHash } from '@better-auth/api-key';
export type {
  ApiKeyMintDeps,
  ApiKeyRevocationRow,
  DeleteApiKeyInput,
  MintApiKeyBody,
  MintApiKeyWithOrgScopeInput,
  MintedApiKey,
  MintedApiKeySummary,
  RevokeApiKeyInput,
} from './api-key-mint.ts';
export {
  apiKeyOwnerPermissionChange,
  apiKeyScopePermissions,
  isGrantableApiKeyPermission,
  parseApiKeyPermissions,
  parseApiKeyPermissionScope,
  permissionKeysToRecord,
  resolveEffectiveApiKeyPermissions,
} from './api-key-permissions.ts';
export type { ApiKeyOwnerPermissionChange, ApiKeyPermissionScope } from './api-key-permissions.ts';
export type { EmailGateFlow, EmailRejectedEvent } from './email-domain-gate.ts';
export {
  createEmailDomainPolicy,
  EMAIL_NOT_ALLOWED_CODE,
  EMAIL_NOT_ALLOWED_MESSAGE,
  parseEmailDomainList,
} from './email-domain-policy.ts';
export type {
  EmailDomainPolicy,
  EmailDomainPolicyOptions,
  EmailDomainVerdict,
  EmailRejectionReason,
} from './email-domain-policy.ts';
export { normalizeDomain } from './email-domain.ts';
export { isMainAppOwnerCapableRole } from './main-app-owner-role.ts';
export { MIN_PASSWORD_LENGTH } from './password-policy.ts';
export { BCRYPT_MAX_PASSWORD_BYTES, comparePassword, hashPassword } from './password.ts';
export { SESSION_PAGE_SIZE } from './session-revocation.ts';
export { httpEndpointPaths, REPLACED_SSO_MANAGEMENT_PATHS } from './replaced-built-in-routes.ts';
export {
  EGRESS_READER_ROLE_SLUG,
  EGRESS_READER_USER_EMAIL,
  OPERATOR_AUTOMATION_ROLE_SLUG,
  OPERATOR_AUTOMATION_USER_EMAIL,
  SEEDED_SERVICE_USER_EMAILS,
} from './seeded-service-users.ts';
export { SERVICE_USER_ORG_DISABLED_REASON, SERVICE_USER_PLATFORM_DISABLED_REASON } from './service-user-ban-reasons.ts';
export { createRedisStorage } from './redis-storage.ts';
export type { PasswordResetEvent } from './password-reset-events.ts';
export type { SignInEvent, SignInMechanism } from './sign-in-events.ts';
export { API_KEY_PREFIX, API_KEY_RATE_LIMIT_MAX, API_KEY_RATE_LIMIT_WINDOW_MS, deriveUserName };

export interface SecondaryStorage {
  get: (key: string) => Promise<unknown>;
  getAndDelete: (key: string) => Promise<unknown>;
  increment: (key: string, ttl: number) => Promise<number>;
  set: (key: string, value: string, ttl?: number) => Promise<void>;
  delete: (key: string) => Promise<void>;
}

export type EmailVerificationOtpType = 'sign-in' | 'email-verification' | 'forget-password' | 'change-email';

export const LOCAL_DEV_TRUSTED_ORIGINS: readonly string[] = ['http://localhost:5173', 'http://localhost:3000'];

// OTP lifetime in seconds; passed to the plugin and forwarded to the host callback so it can render an expiry the plugin doesn't expose to the caller.
const EMAIL_OTP_EXPIRES_IN_SECONDS = 300;

export interface StaffHostAuthOptions {
  /** host of the staff hostname, with the port when it is not the default */
  host: string;
  protocol: 'http' | 'https';
  /** base URL of each other hostname */
  fallbackBaseUrl: string;
  /** true when the present request arrived on the staff hostname */
  isStaffHostRequest: () => boolean;
}

export interface CreateAuthClientOptions {
  prismaClient: PrismaClient;
  /** Signs sessions and encrypts tokens. Omitted, better-auth reads BETTER_AUTH_SECRET: the hub's behaviour. */
  secret?: string;
  trustedOrigins?: string[];
  secondaryStorage?: SecondaryStorage;
  sendResetPassword?: (data: { user: { email: string; name: string }; url: string; token: string }) => Promise<void>;
  sendVerificationOtp?: (data: {
    email: string;
    otp: string;
    type: EmailVerificationOtpType;
    expiresIn: number;
  }) => Promise<void>;
  /** Sent instead of the verification code when someone signs up with an address that already has an account; better-auth only calls it while email verification is required. */
  sendExistingAccountNotice?: (data: { user: { email: string; name: string } }) => Promise<void>;
  /** Local-dev/automation only: trust every origin and disable CSRF. Passed explicitly by the host — this package never reads `process.env`, so the decision can't bypass the host's safety checks (apps/api/src/common/local-simulation.ts). */
  relaxOrigins?: boolean;
  /** Overrides {@link MIN_PASSWORD_LENGTH}; the host only lowers it under its auth-bypass policy. */
  minPasswordLength?: number;
  /** Local-dev/automation only: skip the Have I Been Pwned lookup, so seeding and e2e can reuse well-known passwords. */
  relaxBreachCheck?: boolean;
  /** Local-dev/automation only: drop the email-verification gate (and its sign-up OTP mail) so seeding and e2e can sign in immediately. Gated by the host's auth-bypass policy — never relaxed in production. */
  relaxEmailVerification?: boolean;
  allowUnverifiedSignUp?: boolean;
  responseFloorMs?: number;
  isEmailDeliveryAvailable?: () => boolean;
  sendSignUpCode?: (data: { email: string; code: string; expiresIn: number }) => Promise<void>;
  /** Local-dev/automation only: disable the rate limiter (parallel e2e workers trip the 5-per-minute sign-up cap). Gated by the host's auth-bypass policy — never relaxed in production. */
  relaxRateLimit?: boolean;
  ssoProvisionUser?: SsoProvisionUser;
  ssoSecretPepper?: string;
  /** Called once per genuine sign-in (never a failed attempt, never sign-up) so the host can write it to its durable audit trail. */
  onSignIn?: (event: SignInEvent) => Promise<void>;
  /** Called when a reset link is requested for an existing account. It runs detached and its failure is swallowed, so the answer is the same for a known and an unknown address. */
  onPasswordResetRequested?: (event: PasswordResetEvent) => Promise<void>;
  /** Called after a reset token was redeemed and the password changed; its failure is swallowed, so the reset still completes. */
  onPasswordResetCompleted?: (event: PasswordResetEvent) => Promise<void>;
  /** A second hostname with its own base URL. Each session is stamped with the hostname that created it. */
  staffHost?: StaffHostAuthOptions;
  /** Refuses new accounts and address changes on listed domains. Omitted, every domain is accepted. */
  emailDomainPolicy?: Pick<EmailDomainPolicy, 'evaluate'>;
  /** Called for each refusal so the host can audit it; it never receives the address itself. */
  onEmailRejected?: (event: EmailRejectedEvent) => void | Promise<void>;
  /** True for a provider whose users skip the policy, so the operator's own identity provider cannot be locked out. */
  isEmailPolicyExemptSsoProvider?: (providerId: string) => Promise<boolean>;
  /** True for a provider whose domain or issuer its organization can no longer hold. Asked at each SSO sign-in, callback and account link. */
  isSsoClaimRefused?: SsoClaimRefusedCheck;
  /** Applied one time to each callback of the host below, so the host can run its own code outside a scope that it opened around the handler. */
  wrapHostCallback?: HostCallbackWrapper;
}

export type HostCallbackWrapper = <Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
) => (...args: Args) => Result;

type FunctionOptionKey = {
  [Key in keyof CreateAuthClientOptions]-?: NonNullable<CreateAuthClientOptions[Key]> extends (
    ...args: never[]
  ) => unknown
    ? Key
    : never;
}[keyof CreateAuthClientOptions];

// each function option of the host: a new one fails the build in wrapHostCallbacks until it is listed there
type HostCallbacks = { [Key in Exclude<FunctionOptionKey, 'wrapHostCallback'>]: CreateAuthClientOptions[Key] };

function wrapHostCallbacks(options: CreateAuthClientOptions): HostCallbacks {
  const wrap = options.wrapHostCallback;
  const wrapped = <Args extends unknown[], Result>(callback: ((...args: Args) => Result) | undefined) =>
    callback && wrap ? wrap(callback) : callback;
  return {
    sendResetPassword: wrapped(options.sendResetPassword),
    sendVerificationOtp: wrapped(options.sendVerificationOtp),
    sendExistingAccountNotice: wrapped(options.sendExistingAccountNotice),
    isEmailDeliveryAvailable: wrapped(options.isEmailDeliveryAvailable),
    sendSignUpCode: wrapped(options.sendSignUpCode),
    ssoProvisionUser: wrapped(options.ssoProvisionUser),
    onSignIn: wrapped(options.onSignIn),
    onPasswordResetRequested: wrapped(options.onPasswordResetRequested),
    onPasswordResetCompleted: wrapped(options.onPasswordResetCompleted),
    onEmailRejected: wrapped(options.onEmailRejected),
    isEmailPolicyExemptSsoProvider: wrapped(options.isEmailPolicyExemptSsoProvider),
    isSsoClaimRefused: wrapped(options.isSsoClaimRefused),
  };
}

// Server-stamped header carrying Express's resolved `req.ip`. Better Auth would otherwise trust the client-spoofable leftmost `x-forwarded-for`/`cf-connecting-ip`; keying the limiter solely on this header makes the host-resolved IP the source of truth (see apps/api/src/auth/auth.controller.ts).
export const INTERNAL_CLIENT_IP_HEADER = 'x-brokkr-client-ip';

const AUTH_BASE_PATH = `${API_PREFIX}/auth`;

export function rethrowAuthError(error: unknown): void {
  if (error) throw error;
}

export const IP_ADDRESS_HEADERS: string[] = [INTERNAL_CLIENT_IP_HEADER];

// the token of the session that this request created, for the after hook that removes it when provisioning is refused
const createdSessionTokens = new WeakMap<object, string>();

function createOrganizationPlugin(): Omit<BetterAuthPlugin, 'endpoints'> & { endpoints: Record<never, never> };
function createOrganizationPlugin(): object {
  return organization({ allowUserToCreateOrganization: true, disableOrganizationDeletion: true });
}

const buildAuthClient = (options: CreateAuthClientOptions) => {
  const {
    prismaClient,
    secret,
    trustedOrigins = [...LOCAL_DEV_TRUSTED_ORIGINS],
    secondaryStorage,
    relaxOrigins = false,
    minPasswordLength,
    relaxBreachCheck = false,
    relaxEmailVerification = false,
    allowUnverifiedSignUp = false,
    responseFloorMs,
    relaxRateLimit = false,
    ssoSecretPepper,
    staffHost,
    emailDomainPolicy,
  } = options;
  const {
    sendResetPassword,
    sendVerificationOtp,
    sendExistingAccountNotice,
    isEmailDeliveryAvailable,
    sendSignUpCode,
    ssoProvisionUser,
    onSignIn,
    onPasswordResetRequested,
    onPasswordResetCompleted,
    onEmailRejected,
    isEmailPolicyExemptSsoProvider,
    isSsoClaimRefused,
  } = wrapHostCallbacks(options);
  const emailGate = createEmailGate({ policy: emailDomainPolicy, onRejected: onEmailRejected });
  const createdByExemptSsoProvider = async (context: Parameters<typeof resolveSessionSsoProviderId>[0]) => {
    if (!isEmailPolicyExemptSsoProvider) return false;
    const providerId = resolveSessionSsoProviderId(context, (authContext) =>
      sharedCallbackProviderIds.get(authContext),
    );
    return providerId !== null && (await isEmailPolicyExemptSsoProvider(providerId));
  };
  const database = prismaAdapter(
    ssoSecretPepper ? withSsoClientSecretDecryption(prismaClient, ssoSecretPepper) : prismaClient,
    { provider: 'postgresql' },
  );
  const activeOrganizationSource = prismaActiveOrganizationSource(prismaClient);
  const passwordResetEvents = createPasswordResetEvents({
    source: activeOrganizationSource,
    onRequested: onPasswordResetRequested,
    onCompleted: onPasswordResetCompleted,
  });
  const verificationOptional = relaxEmailVerification || allowUnverifiedSignUp;
  const organizationPlugin = createOrganizationPlugin();
  const apiKeyPlugin = apiKey({
    defaultPrefix: API_KEY_PREFIX,
    enableMetadata: true,
    keyExpiration: { minExpiresIn: API_KEY_MIN_EXPIRES_IN_DAYS, maxExpiresIn: API_KEY_MAX_EXPIRES_IN_DAYS },
    rateLimit: {
      enabled: true,
      timeWindow: API_KEY_RATE_LIMIT_WINDOW_MS,
      maxRequests: API_KEY_RATE_LIMIT_MAX,
    },
    schema: {
      apikey: {
        modelName: 'apiKey',
        fields: {
          referenceId: 'userId',
        },
      },
    },
  });
  const emailOtpPlugin = emailOTP({
    expiresIn: EMAIL_OTP_EXPIRES_IN_SECONDS,
    // Hash the OTP value at rest; verification compares hashes, so a leaked row can't be replayed.
    storeOTP: 'hashed',
    sendVerificationOnSignUp: !verificationOptional,
    overrideDefaultEmailVerification: true,
    // backstop for the disabled /sign-in/email-otp: a server-side call must not mint a passwordless user
    disableSignUp: true,
    // Per-IP backstop for the unauthenticated resend on /auth/verify-email (matches the plugin
    // default; pinned so a library change can't loosen it). The client also enforces a cooldown.
    rateLimit: { window: 60, max: 3 },
    sendVerificationOTP: async ({ email, otp, type }) => {
      await sendVerificationOtp?.({ email, otp, type, expiresIn: EMAIL_OTP_EXPIRES_IN_SECONDS });
    },
  });
  const staffHostBaseURL = staffHost
    ? { allowedHosts: [staffHost.host], fallback: staffHost.fallbackBaseUrl, protocol: staffHost.protocol }
    : undefined;
  return betterAuth({
    ...(secret ? { secret } : {}),
    ...(staffHostBaseURL ? { baseURL: staffHostBaseURL } : {}),
    basePath: AUTH_BASE_PATH,
    // disabled over HTTP only: the hub serves these through its own API and still calls them through auth.api
    disabledPaths: [
      ...REPLACED_SSO_MANAGEMENT_PATHS,
      ...emailOtpDisabledPaths(emailOtpPlugin),
      ...httpEndpointPaths(organizationPlugin),
      ...httpEndpointPaths(apiKeyPlugin),
    ],
    advanced: {
      ...hostOnlyCookieOptions({ baseURL: staffHostBaseURL, basePath: AUTH_BASE_PATH }),
      ipAddress: {
        ipAddressHeaders: IP_ADDRESS_HEADERS,
      },
      // the library can trust x-forwarded-host under a dynamic baseURL unless this is false, and the hub reads the Host header only
      trustedProxyHeaders: false,
      database: { validateSchema: false },
      ...(relaxOrigins ? { disableCSRFCheck: true } : {}),
    },
    database,
    trustedOrigins: relaxOrigins ? ['*'] : trustedOrigins,
    secondaryStorage,
    // Encrypt OAuth access/refresh tokens at rest; a backstop for the upcoming customer SSO providers.
    account: { encryptOAuthTokens: true },
    // Hash reset-password tokens and OTP identifiers at rest so a leaked DB row can't be replayed.
    // storeInDatabase: with secondary storage alone the library has no verification model, and the email OTP plugin throws.
    verification: { storeIdentifier: 'hashed', storeInDatabase: true },
    // Deliberately the only brake on credential guessing: per-account lockout hands anyone who knows an
    // email address a denial-of-service primitive. Revisit with a CAPTCHA on /sign-in/email instead.
    rateLimit: {
      enabled: !relaxRateLimit,
      window: 60,
      max: 100,
      ...(secondaryStorage ? { storage: 'secondary-storage' as const } : {}),
      customRules: {
        '/sign-in/email': { window: 60, max: 5 },
        '/sign-in/sso': { window: 60, max: 5 },
        '/sign-up/email': { window: 60, max: 5 },
        '/sign-up/request-code': { window: 60, max: 3 },
        '/sign-up/complete': { window: 60, max: 5 },
        '/sign-up/mode': { window: 60, max: 30 },
        '/forget-password': { window: 60, max: 3 },
        '/request-password-reset': { window: 60, max: 3 },
      },
    },
    user: {
      additionalFields: {
        // The default lets an SSO sign-up (the profile carries only `name`) past better-auth's required check;
        // user.create.before derives the names. Password sign-up still requires both (hooks.before).
        firstName: {
          type: 'string',
          required: true,
          defaultValue: '',
        },
        lastName: {
          type: 'string',
          required: true,
          defaultValue: '',
        },
      },
    },
    session: {
      storeSessionInDatabase: true,
      additionalFields: {
        activeOrganizationId: {
          type: 'string',
          required: false,
        },
        ssoProviderId: {
          type: 'string',
          required: false,
          input: false,
        },
        // no defaultValue: it would make the inferred key required, and the create hook sets the value each time
        staffHost: {
          type: 'boolean',
          required: false,
          input: false,
        },
      },
    },
    emailAndPassword: {
      enabled: true,
      maxPasswordLength: MAX_PASSWORD_LENGTH,
      requireEmailVerification: !verificationOptional,
      revokeSessionsOnPasswordReset: true,
      minPasswordLength: minPasswordLength ?? MIN_PASSWORD_LENGTH,
      password: {
        hash: async (password) => hashPassword(password),
        verify: async ({ hash, password }) => comparePassword(password, hash),
      },
      sendResetPassword: sendResetPassword
        ? async (data) => {
            passwordResetEvents.requested?.({ id: data.user.id, email: data.user.email });
            await sendResetPassword({
              user: { email: data.user.email, name: data.user.name },
              url: data.url,
              token: data.token,
            });
          }
        : undefined,
      onPasswordReset: passwordResetEvents.completed
        ? async ({ user }, request) => {
            passwordResetEvents.completed?.(request, { id: user.id, email: user.email });
          }
        : undefined,
      onExistingUserSignUp: sendExistingAccountNotice
        ? async ({ user }) => {
            await sendExistingAccountNotice({ user: { email: user.email, name: user.name } });
          }
        : undefined,
    },
    databaseHooks: {
      // encryptOAuthTokens never covers idToken (a signed identity JWT), and nothing reads it back, so
      // drop it on every account write; access/refresh tokens stay, encrypted, for future customer SSO.
      account: {
        create: {
          before: async (account, context) =>
            runAccountCreateBeforeHook({ prismaClient, verificationOptional, isSsoClaimRefused }, account, context),
        },
        update: { before: async (account) => ({ data: { ...account, idToken: null } }) },
      },
      session: {
        create: {
          before: async (session, context) => {
            if (context) createdSessionTokens.set(context.context, session.token);
            const user = await prismaClient.user.findUnique({
              where: { id: session.userId },
              select: { banned: true, banExpires: true },
            });
            if (user?.banned && (!user.banExpires || user.banExpires > new Date())) {
              throw new APIError('FORBIDDEN', {
                message: 'There is an issue with your account, please contact support',
              });
            }
            // start the session in an organization, so the first requests after sign-in pass the guard
            // instead of failing until the client picks one
            const provided = readActiveOrganizationId(session);
            const activeOrganizationId =
              provided ?? (await resolveActiveOrganizationId(activeOrganizationSource, session.userId));
            const ssoProviderId = resolveSessionSsoProviderId(context, (authContext) =>
              sharedCallbackProviderIds.get(authContext),
            );
            return {
              data: {
                ...session,
                activeOrganizationId,
                ssoProviderId,
                staffHost: staffHost?.isStaffHostRequest() ?? false,
              },
            };
          },
        },
      },
      user: {
        create: {
          before: async (user, context) => {
            if (!(await createdByExemptSsoProvider(context))) {
              await emailGate.assertAllowed(user.email, 'user-create', context);
            }
            const { firstName, lastName } = deriveUserName(user);
            return {
              data: {
                ...user,
                firstName,
                lastName,
              },
            };
          },
        },
        update: {
          before: async (user, context) => runUserUpdateBeforeHook({ prismaClient, emailGate }, user, context),
        },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) =>
        runBeforeHook(
          {
            prismaClient,
            verificationOptional,
            emailGate,
            isSsoClaimRefused,
            onPasswordResetStarting: passwordResetEvents.completing,
          },
          {
            path: ctx.path,
            request: ctx.request,
            body: ctx.body,
            query: ctx.query,
            context: ctx.context,
          },
        ),
      ),
      // The SSO plugin's `missing_user_info` redirect has no hook of its own, so this inspects the
      // dispatched response after the fact instead of patching the vendored endpoint.
      after: createAuthMiddleware(async (ctx) => {
        const returned = ctx.context.returned;
        if (isRefusedSsoProvisioning(returned)) {
          const token = createdSessionTokens.get(ctx.context);
          if (token) await ctx.context.internalAdapter.deleteSession(token);
          return;
        }
        if (ctx.path !== SSO_CALLBACK_PATH) return;
        if (!isAPIError(returned) || !(returned.headers instanceof Headers)) return;
        const location = returned.headers.get('location');
        if (!location) return;
        const errorDescription = new URL(location, ctx.context.baseURL).searchParams.get('error_description');
        if (errorDescription !== 'missing_user_info') return;
        // the before hook resolved the provider from OAuth `state`
        const providerId = sharedCallbackProviderIds.get(ctx.context) ?? 'unknown';
        ctx.context.logger.warn(
          `SSO callback for provider ${providerId} is missing required user info from the IdP ` +
            '(no usable email or id claim). For Microsoft Entra ID, this usually means the tenant has not added ' +
            '"email" as an Optional Claim on the app registration.',
        );
      }),
    },
    plugins: [
      organizationPlugin,
      apiKeyPlugin,
      twoFactor({
        issuer: 'Hydra OS',
      }),
      ...(relaxBreachCheck ? [] : [breachedPasswordCheck()]),
      ...(isEmailDeliveryAvailable && sendSignUpCode
        ? [
            signUpVerification({
              isEmailDeliveryAvailable,
              sendSignUpCode,
              sendExistingAccountNotice,
              relaxEmailVerification,
              allowUnverifiedSignUp,
              responseFloorMs,
            }),
          ]
        : []),
      emailOtpPlugin,
      sso({
        organizationProvisioning: {
          disabled: true,
        },
        disableImplicitSignUp: false,
        trustEmailVerified: true,
        provisionUserOnEveryLogin: true,
        provisionUser: createSsoProvisionUserAdapter(prismaClient, ssoProvisionUser),
        providersLimit: Number.MAX_SAFE_INTEGER,
        // Shared callback for every org — the provider resolves from OAuth state (see
        // rejectUnavailableSharedSsoCallback), not the URL; relative, so it resolves like basePath above.
        redirectURI: SSO_CALLBACK_PATH,
      }),
      revokeOtherSessionsOnPasswordChange(),
      endStoredSessionsOnRevoke(),
      ...(onSignIn ? [signInEventLogging(onSignIn)] : []),
    ],
  });
};

type BuiltAuthClient = ReturnType<typeof buildAuthClient>;
type ApiKeyEndpoints = ReturnType<typeof apiKey>['endpoints'];

export type AuthClient = BuiltAuthClient & {
  api: Pick<
    ApiKeyEndpoints,
    'createApiKey' | 'verifyApiKey' | 'getApiKey' | 'updateApiKey' | 'deleteApiKey' | 'listApiKeys'
  >;
};

export function createAuthClient(options: CreateAuthClientOptions): AuthClient;
export function createAuthClient(options: CreateAuthClientOptions): BuiltAuthClient {
  return buildAuthClient(options);
}

export type Session = AuthClient['$Infer']['Session'];
type VerifyApiKeyResult = Awaited<ReturnType<AuthClient['api']['verifyApiKey']>>;
type BaseApiKey = NonNullable<VerifyApiKeyResult['key']>;

export type APIKey = BaseApiKey & {
  organizationId: string;
};
