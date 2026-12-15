import { SSO_CALLBACK_PATH } from '@repo/api-client';
import type { PrismaClient } from '@repo/database';
import {
  assertSsoAccountCreationAllowed,
  pinSsoSignInProvider,
  rejectSsoOrganizationSlugRequest,
  rejectSsoRequiredPasswordAuth,
  rejectSsoRequiredPasswordReset,
  rejectSsoSignUpRequest,
  rejectUnavailableSharedSsoCallback,
  rejectUnavailableSsoCallback,
  rejectUnavailableSsoSignIn,
  type FindVerificationValue,
} from '@repo/sso';
import { APIError } from 'better-auth/api';

import { isMainAppOwnerCapableRole } from './main-app-owner-role.ts';
import { assertSignUpNamesPresent } from './name.ts';
import { SSO_PROVIDER_CALLBACK_PATHS } from './session-provenance.ts';

// Carries the provider the shared callback's before hook resolves from OAuth `state` to the session create
// hook and the after hook's `missing_user_info` warning; keyed on `ctx.context`, one AuthContext per request.
export const sharedCallbackProviderIds = new WeakMap<object, string>();

export interface AuthHookDeps {
  prismaClient: PrismaClient;
  verificationOptional: boolean;
}

export interface BeforeHookInput {
  path: string;
  body?: unknown;
  query?: unknown;
  params?: unknown;
  context: { internalAdapter: { findVerificationValue: FindVerificationValue } };
}

export const runBeforeHook = async ({ prismaClient, verificationOptional }: AuthHookDeps, ctx: BeforeHookInput) => {
  if (ctx.path === '/sign-up/email') {
    if (!verificationOptional) {
      throw new APIError('FORBIDDEN', {
        message: 'Sign up with a verification code instead',
        code: 'SIGN_UP_REQUIRES_EMAIL_VERIFICATION',
      });
    }
    assertSignUpNamesPresent(ctx.body);
  }
  // the email OTP routes mint a session or a password from the same body email, so the same rule holds them
  if (ctx.path === '/sign-in/email' || ctx.path === '/sign-in/email-otp' || ctx.path === '/email-otp/reset-password') {
    await rejectSsoRequiredPasswordAuth(prismaClient, ctx.body, isMainAppOwnerCapableRole);
  }
  if (ctx.path === '/reset-password') {
    // internalAdapter.findVerificationValue mirrors the real route's hashed/secondaryStorage-aware lookup.
    await rejectSsoRequiredPasswordReset(prismaClient, ctx.body, ctx.query, isMainAppOwnerCapableRole, (identifier) =>
      ctx.context.internalAdapter.findVerificationValue(identifier),
    );
  }
  if (ctx.path === '/sign-in/sso') {
    rejectSsoSignUpRequest(ctx.body);
    rejectSsoOrganizationSlugRequest(ctx.body);
    const pinnedProviderId = await rejectUnavailableSsoSignIn(prismaClient, ctx.body);
    if (pinnedProviderId) return { context: { body: pinSsoSignInProvider(ctx.body, pinnedProviderId) } };
  }
  if (SSO_PROVIDER_CALLBACK_PATHS.has(ctx.path)) {
    await rejectUnavailableSsoCallback(prismaClient, ctx.params);
  }
  if (ctx.path === SSO_CALLBACK_PATH) {
    // Non-destructive lookup (the endpoint's own parseState call consumes the record afterward);
    // the session create hook stamps the session from the stashed provider, so it is security-relevant.
    const ssoCallbackProviderId = await rejectUnavailableSharedSsoCallback(prismaClient, ctx.query, (identifier) =>
      ctx.context.internalAdapter.findVerificationValue(identifier),
    );
    if (ssoCallbackProviderId) sharedCallbackProviderIds.set(ctx.context, ssoCallbackProviderId);
  }
};

export interface AccountCreateHookContext {
  context: { internalAdapter: { findUserById: (userId: string) => Promise<{ emailVerified: boolean } | null> } };
}

export const runAccountCreateBeforeHook = async <TAccount extends { userId: string; providerId: string }>(
  { prismaClient, verificationOptional }: AuthHookDeps,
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
  await assertSsoAccountCreationAllowed(prismaClient, account);
  return { data: { ...account, idToken: null } };
};
