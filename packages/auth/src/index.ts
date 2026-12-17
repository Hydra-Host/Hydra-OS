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
  SSO_PROVISIONING_FAILED_CODE,
  withSsoClientSecretDecryption,
  type SsoProvisionUser,
} from '@repo/sso';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from 'better-auth/adapters/prisma';
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api';
import { emailOTP, organization, twoFactor } from 'better-auth/plugins';

import {
  prismaActiveOrganizationSource,
  readActiveOrganizationId,
  resolveActiveOrganizationId,
} from './active-organization.ts';
import { API_KEY_PREFIX, API_KEY_RATE_LIMIT_MAX, API_KEY_RATE_LIMIT_WINDOW_MS } from './api-key-options.ts';
import { runAccountCreateBeforeHook, runBeforeHook, sharedCallbackProviderIds } from './before-hooks.ts';
import { deriveUserName } from './name.ts';
import { revokeOtherSessionsOnPasswordChange } from './password-change-session-revocation.ts';
import { breachedPasswordCheck, MIN_PASSWORD_LENGTH } from './password-policy.ts';
import { comparePassword, hashPassword } from './password.ts';
import { httpEndpointPaths, REPLACED_SSO_MANAGEMENT_PATHS } from './replaced-built-in-routes.ts';
import { resolveSessionSsoProviderId } from './session-provenance.ts';
import { signInEventLogging, type SignInEvent } from './sign-in-events.ts';
import { MAX_PASSWORD_LENGTH } from './sign-up-schemas.ts';
import { signUpVerification } from './sign-up-verification.ts';

export { mintApiKeyWithOrgScope, revokeApiKeyWithFallback } from './api-key-mint.ts';
export type {
  ApiKeyMintDeps,
  DeleteApiKeyInput,
  MintApiKeyBody,
  MintApiKeyWithOrgScopeInput,
  MintedApiKey,
  MintedApiKeySummary,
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
export { isMainAppOwnerCapableRole } from './main-app-owner-role.ts';
export { MIN_PASSWORD_LENGTH } from './password-policy.ts';
export { BCRYPT_MAX_PASSWORD_BYTES, comparePassword, hashPassword } from './password.ts';
export { REPLACED_SSO_MANAGEMENT_PATHS } from './replaced-built-in-routes.ts';
export {
  EGRESS_READER_ROLE_SLUG,
  EGRESS_READER_USER_EMAIL,
  OPERATOR_AUTOMATION_ROLE_SLUG,
  OPERATOR_AUTOMATION_USER_EMAIL,
  SEEDED_SERVICE_USER_EMAILS,
} from './seeded-service-users.ts';
export { SERVICE_USER_ORG_DISABLED_REASON, SERVICE_USER_PLATFORM_DISABLED_REASON } from './service-user-ban-reasons.ts';
export type { SignInEvent, SignInMechanism } from './sign-in-events.ts';
export { API_KEY_PREFIX, API_KEY_RATE_LIMIT_MAX, API_KEY_RATE_LIMIT_WINDOW_MS, deriveUserName };

export interface SecondaryStorage {
  get: (key: string) => Promise<unknown>;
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
  /** A second hostname with its own base URL. Each session is stamped with the hostname that created it. */
  staffHost?: StaffHostAuthOptions;
}

// Server-stamped header carrying Express's resolved `req.ip`. Better Auth would otherwise trust the client-spoofable leftmost `x-forwarded-for`/`cf-connecting-ip`; keying the limiter solely on this header makes the host-resolved IP the source of truth (see apps/api/src/auth/auth.controller.ts).
export const INTERNAL_CLIENT_IP_HEADER = 'x-brokkr-client-ip';

export const IP_ADDRESS_HEADERS: string[] = [INTERNAL_CLIENT_IP_HEADER];

// the token of the session that this request created, for the after hook that removes it when provisioning is refused
const createdSessionTokens = new WeakMap<object, string>();

export const createAuthClient = ({
  prismaClient,
  trustedOrigins = [...LOCAL_DEV_TRUSTED_ORIGINS],
  secondaryStorage,
  sendResetPassword,
  sendVerificationOtp,
  sendExistingAccountNotice,
  relaxOrigins = false,
  minPasswordLength,
  relaxBreachCheck = false,
  relaxEmailVerification = false,
  allowUnverifiedSignUp = false,
  responseFloorMs,
  isEmailDeliveryAvailable,
  sendSignUpCode,
  relaxRateLimit = false,
  ssoProvisionUser,
  ssoSecretPepper,
  onSignIn,
  staffHost,
}: CreateAuthClientOptions) => {
  const database = prismaAdapter(
    ssoSecretPepper ? withSsoClientSecretDecryption(prismaClient, ssoSecretPepper) : prismaClient,
    { provider: 'postgresql' },
  );
  const activeOrganizationSource = prismaActiveOrganizationSource(prismaClient);
  const verificationOptional = relaxEmailVerification || allowUnverifiedSignUp;
  const organizationPlugin = organization({
    allowUserToCreateOrganization: true,
    disableOrganizationDeletion: true,
  });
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
  return betterAuth({
    ...(staffHost
      ? {
          baseURL: {
            allowedHosts: [staffHost.host],
            fallback: staffHost.fallbackBaseUrl,
            protocol: staffHost.protocol,
          },
        }
      : {}),
    basePath: `${API_PREFIX}/auth`,
    // disabled over HTTP only: the hub serves these through its own API and still calls them through auth.api
    disabledPaths: [
      ...REPLACED_SSO_MANAGEMENT_PATHS,
      ...httpEndpointPaths(organizationPlugin),
      ...httpEndpointPaths(apiKeyPlugin),
    ],
    advanced: {
      ipAddress: {
        ipAddressHeaders: IP_ADDRESS_HEADERS,
      },
      // 1.6 trusts x-forwarded-host under a dynamic baseURL unless this is false, and the hub reads the Host header only
      trustedProxyHeaders: false,
      ...(relaxOrigins ? { disableCSRFCheck: true } : {}),
    },
    database,
    trustedOrigins: relaxOrigins ? ['*'] : trustedOrigins,
    secondaryStorage,
    // Encrypt OAuth access/refresh tokens at rest; a backstop for the upcoming customer SSO providers.
    account: { encryptOAuthTokens: true },
    // Hash reset-password tokens and OTP identifiers at rest so a leaked DB row can't be replayed.
    verification: { storeIdentifier: 'hashed' },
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
            await sendResetPassword({
              user: { email: data.user.email, name: data.user.name },
              url: data.url,
              token: data.token,
            });
          }
        : undefined,
      onExistingUserSignUp: sendExistingAccountNotice
        ? async ({ user }) => {
            await sendExistingAccountNotice({ user: { email: user.email, name: user.name } });
          }
        : undefined,
    },
    databaseHooks: {
      // encryptOAuthTokens never covers idToken (a signed identity JWT) in 1.6.23, and nothing reads it back, so
      // drop it on every account write; access/refresh tokens stay, encrypted, for future customer SSO.
      account: {
        create: {
          before: async (account, context) =>
            runAccountCreateBeforeHook({ prismaClient, verificationOptional }, account, context),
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
          before: async (user) => {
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
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) =>
        runBeforeHook(
          { prismaClient, verificationOptional },
          { path: ctx.path, body: ctx.body, query: ctx.query, params: ctx.params, context: ctx.context },
        ),
      ),
      // The SSO plugin's `missing_user_info` redirect has no hook of its own, so this inspects the
      // dispatched response after the fact instead of patching the vendored endpoint.
      after: createAuthMiddleware(async (ctx) => {
        const returned = ctx.context.returned;
        if (isAPIError(returned) && returned.body?.code === SSO_PROVISIONING_FAILED_CODE) {
          const token = createdSessionTokens.get(ctx.context);
          if (token) await ctx.context.internalAdapter.deleteSession(token);
          return;
        }
        if (ctx.path !== '/sso/callback/:providerId' && ctx.path !== SSO_CALLBACK_PATH) return;
        if (!isAPIError(returned) || !(returned.headers instanceof Headers)) return;
        const location = returned.headers.get('location');
        if (!location) return;
        const errorDescription = new URL(location, ctx.context.baseURL).searchParams.get('error_description');
        if (errorDescription !== 'missing_user_info') return;
        // The shared `/sso/callback` route (below) is what real IdP redirects hit, so params.providerId
        // is normally undefined; fall back to what the before hook resolved from OAuth `state`.
        const providerId = ctx.params?.providerId ?? sharedCallbackProviderIds.get(ctx.context) ?? 'unknown';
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
      emailOTP({
        expiresIn: EMAIL_OTP_EXPIRES_IN_SECONDS,
        // Hash the OTP value at rest; verification compares hashes, so a leaked row can't be replayed.
        storeOTP: 'hashed',
        sendVerificationOnSignUp: !verificationOptional,
        overrideDefaultEmailVerification: true,
        // Otherwise POST /sign-in/email-otp mints a passwordless user on no match, skipping
        // minPasswordLength and the breach check. Nothing here calls type:"sign-in".
        disableSignUp: true,
        // Per-IP backstop for the unauthenticated resend on /auth/verify-email (matches the plugin
        // default; pinned so a library change can't loosen it). The client also enforces a cooldown.
        rateLimit: { window: 60, max: 3 },
        sendVerificationOTP: async ({ email, otp, type }) => {
          await sendVerificationOtp?.({ email, otp, type, expiresIn: EMAIL_OTP_EXPIRES_IN_SECONDS });
        },
      }),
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
      ...(onSignIn ? [signInEventLogging(onSignIn)] : []),
    ],
  });
};

export type AuthClient = ReturnType<typeof createAuthClient>;
export type Session = AuthClient['$Infer']['Session'];
type VerifyApiKeyResult = Awaited<ReturnType<AuthClient['api']['verifyApiKey']>>;
type BaseApiKey = NonNullable<VerifyApiKeyResult['key']>;

export type APIKey = BaseApiKey & {
  organizationId: string;
};
