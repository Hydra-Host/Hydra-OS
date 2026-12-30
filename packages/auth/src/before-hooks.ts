import { personNameViolationMessage, SSO_CALLBACK_PATH } from '@repo/api-client';
import type { PrismaClient } from '@repo/database';
import {
  assertSsoAccountCreationAllowed,
  pinSsoSignInProvider,
  rejectSsoOrganizationSlugRequest,
  rejectSsoRequiredPasswordAuth,
  rejectSsoRequiredPasswordReset,
  rejectSsoSignUpRequest,
  rejectUnavailableSharedSsoCallback,
  rejectUnavailableSsoSignIn,
  type FindVerificationValue,
  type SsoClaimRefusedCheck,
} from '@repo/sso';
import { APIError } from 'better-auth/api';

import { stringField, type EmailGate, type EmailGateRequest } from './email-domain-gate.ts';
import { isMainAppOwnerCapableRole } from './main-app-owner-role.ts';
import { assertSignUpNamesPresent } from './name.ts';
import { UNSERVED_SSO_PROTOCOL_PATHS } from './replaced-built-in-routes.ts';

// Carries the provider the shared callback's before hook resolves from OAuth `state` to the session create
// hook and the after hook's `missing_user_info` warning; keyed on `ctx.context`, one AuthContext per request.
export const sharedCallbackProviderIds = new WeakMap<object, string>();

const EMAIL_OTP_SEND_PATH = '/email-otp/send-verification-otp';
const PERSON_NAME_FIELDS = [
  ['name', 'Name'],
  ['firstName', 'First name'],
  ['lastName', 'Last name'],
] as const;

// Request bodies only: names an identity provider supplies at sign-in do not pass through here.
function assertPersonNamesAllowed(body: unknown): void {
  for (const [key, label] of PERSON_NAME_FIELDS) {
    const value = stringField(body, key);
    const message = value === undefined ? null : personNameViolationMessage(label, value);
    if (message) throw new APIError('BAD_REQUEST', { message, code: 'INVALID_NAME_CHARACTERS' });
  }
}

export interface AuthHookDeps {
  prismaClient: PrismaClient;
  verificationOptional: boolean;
  emailGate?: EmailGate;
  isSsoClaimRefused?: SsoClaimRefusedCheck;
  onPasswordResetStarting?: (request: object, user: { id: string; email: string }) => Promise<void>;
}

export interface BeforeHookInput {
  path: string;
  request?: unknown;
  body?: unknown;
  query?: unknown;
  context: { internalAdapter: { findVerificationValue: FindVerificationValue } };
}

export const runBeforeHook = async (
  { prismaClient, verificationOptional, emailGate, isSsoClaimRefused, onPasswordResetStarting }: AuthHookDeps,
  ctx: BeforeHookInput,
) => {
  if (UNSERVED_SSO_PROTOCOL_PATHS.includes(ctx.path)) throw new APIError('NOT_FOUND');
  await emailGate?.assertRequestAllowed(ctx);
  if (ctx.path === '/sign-up/email') {
    if (!verificationOptional) {
      throw new APIError('FORBIDDEN', {
        message: 'Sign up with a verification code instead',
        code: 'SIGN_UP_REQUIRES_EMAIL_VERIFICATION',
      });
    }
    assertSignUpNamesPresent(ctx.body);
    assertPersonNamesAllowed(ctx.body);
  }
  if (ctx.path === '/update-user') assertPersonNamesAllowed(ctx.body);
  if (ctx.path === EMAIL_OTP_SEND_PATH && stringField(ctx.body, 'type') !== 'email-verification') {
    throw new APIError('BAD_REQUEST', { message: 'Invalid OTP type' });
  }
  if (ctx.path === '/sign-in/email') {
    await rejectSsoRequiredPasswordAuth(prismaClient, ctx.body, isMainAppOwnerCapableRole);
  }
  if (ctx.path === '/reset-password') {
    // internalAdapter.findVerificationValue mirrors the real route's hashed/secondaryStorage-aware lookup.
    const user = await rejectSsoRequiredPasswordReset(
      prismaClient,
      ctx.body,
      ctx.query,
      isMainAppOwnerCapableRole,
      (identifier) => ctx.context.internalAdapter.findVerificationValue(identifier),
    );
    if (user && typeof ctx.request === 'object' && ctx.request !== null) {
      await onPasswordResetStarting?.(ctx.request, user);
    }
  }
  if (ctx.path === '/sign-in/sso') {
    rejectSsoSignUpRequest(ctx.body);
    rejectSsoOrganizationSlugRequest(ctx.body);
    const pinnedProviderId = await rejectUnavailableSsoSignIn(prismaClient, ctx.body, isSsoClaimRefused);
    if (pinnedProviderId) return { context: { body: pinSsoSignInProvider(ctx.body, pinnedProviderId) } };
  }
  if (ctx.path === SSO_CALLBACK_PATH) {
    // Non-destructive lookup (the endpoint's own parseState call consumes the record afterward);
    // the session create hook stamps the session from the stashed provider, so it is security-relevant.
    const ssoCallbackProviderId = await rejectUnavailableSharedSsoCallback(
      prismaClient,
      ctx.query,
      (identifier) => ctx.context.internalAdapter.findVerificationValue(identifier),
      isSsoClaimRefused,
    );
    if (ssoCallbackProviderId) sharedCallbackProviderIds.set(ctx.context, ssoCallbackProviderId);
  }
};

export interface AccountCreateHookContext {
  context: { internalAdapter: { findUserById: (userId: string) => Promise<{ emailVerified: boolean } | null> } };
}

export const runAccountCreateBeforeHook = async <TAccount extends { userId: string; providerId: string }>(
  { prismaClient, verificationOptional, isSsoClaimRefused }: AuthHookDeps,
  account: TAccount,
  context: AccountCreateHookContext | null,
) => {
  if (account.providerId === 'credential' && !verificationOptional) {
    const owner = context
      ? await context.context.internalAdapter.findUserById(account.userId)
      : await prismaClient.user.findUnique({
          where: { id: account.userId },
          select: { emailVerified: true },
        });
    if (!owner?.emailVerified) {
      throw new APIError('FORBIDDEN', {
        message: 'A password cannot be set until the email address is verified',
        code: 'PASSWORD_REQUIRES_VERIFIED_EMAIL',
      });
    }
  }
  await assertSsoAccountCreationAllowed(prismaClient, account, isSsoClaimRefused);
  return { data: { ...account, idToken: null } };
};

export const runUserUpdateBeforeHook = async (
  { prismaClient, emailGate }: Pick<AuthHookDeps, 'prismaClient' | 'emailGate'>,
  user: { email?: unknown },
  context: EmailGateRequest | null,
) => {
  if (!emailGate?.enabled || typeof user.email !== 'string') return;
  // An update that keeps a stored address attaches nothing new, so existing accounts stay untouched.
  const holder = await prismaClient.user.findUnique({ where: { email: user.email }, select: { id: true } });
  if (!holder) await emailGate.assertAllowed(user.email, 'email-change', context);
};
