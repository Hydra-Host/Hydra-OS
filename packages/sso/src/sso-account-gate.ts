import { SSO_LINK_REFUSED_CODE, SSO_SIGN_UP_REFUSED_CODE } from '@repo/api-client';
import type { PrismaClient } from '@repo/database';
import { APIError } from 'better-auth/api';
import { z } from 'zod';

import {
  domainMatches,
  ssoClaimIsRefused,
  ssoClaimRefusedError,
  ssoProviderCanSignIn,
  type SsoClaimRefusedCheck,
} from './sso-gate.ts';

export type SsoProvisionUser = (data: {
  userId: string;
  email: string;
  providerId: string;
  organizationId: string;
  domain: string;
  /** Raw ID-token/userinfo claims from the IdP for this sign-in; used to resolve a role-claim mapping. */
  claims: Record<string, unknown>;
}) => Promise<void>;

const AccountRowSchema = z.object({
  userId: z.string(),
  providerId: z.string(),
});

const SsoProvisionDataSchema = z.object({
  user: z.object({ id: z.string(), email: z.string() }),
  provider: z.object({
    providerId: z.string(),
    organizationId: z.string().nullish(),
    domain: z.string(),
  }),
  // IdP-controlled shape, so z.record(z.unknown()) rather than z.any() — never validated here.
  userInfo: z.record(z.unknown()),
});

const LINK_REJECTION_MESSAGE =
  'This account could not be linked automatically. Sign in with your password, then link SSO from your account settings.';

const SIGN_UP_REJECTION_MESSAGE =
  'Your account is not eligible for SSO sign-up. Ask an administrator for an invitation.';

export const SSO_PROVISIONING_FAILED_CODE = 'SSO_PROVISIONING_FAILED';
export const SSO_PROVISIONING_FAILED_MESSAGE =
  'SSO sign-in could not be completed. Ask an administrator of your organization.';

const linkRefused = () =>
  new APIError('UNAUTHORIZED', { code: SSO_LINK_REFUSED_CODE, message: LINK_REJECTION_MESSAGE });

const signUpRefused = () =>
  new APIError('UNAUTHORIZED', { code: SSO_SIGN_UP_REFUSED_CODE, message: SIGN_UP_REJECTION_MESSAGE });

const FRESH_SIGNUP_WINDOW_MS = 60_000;

const normalizeEmail = (email: string): string => email.trim().toLowerCase();

const isFreshSignup = (user: { createdAt: Date }): boolean =>
  Date.now() - user.createdAt.getTime() < FRESH_SIGNUP_WINDOW_MS;

const hasPendingInvitation = async (
  prismaClient: PrismaClient,
  organizationId: string,
  email: string,
): Promise<boolean> => {
  const match = await prismaClient.invitation.findFirst({
    where: {
      organizationId,
      status: 'pending',
      expiresAt: { gt: new Date() },
      email: { equals: normalizeEmail(email), mode: 'insensitive' },
    },
    select: { id: true },
  });
  return match !== null;
};

// a failed read counts as strict, so an unknown mode never lets a sign-in through
const isStrictProvider = async (prismaClient: PrismaClient, providerId: string): Promise<boolean> => {
  try {
    const provider = await prismaClient.ssoProvider.findUnique({ where: { providerId }, select: { strict: true } });
    return provider?.strict === true;
  } catch (error) {
    console.error(`[sso-provisioning] could not read the mode of provider=${providerId}; treated as strict`, error);
    return true;
  }
};

export const createSsoProvisionUserAdapter = (prismaClient: PrismaClient, ssoProvisionUser?: SsoProvisionUser) => {
  return async (data: unknown): Promise<void> => {
    if (!ssoProvisionUser) return;
    const parsed = SsoProvisionDataSchema.parse(data);
    if (!parsed.provider.organizationId) return;
    try {
      await ssoProvisionUser({
        userId: parsed.user.id,
        email: parsed.user.email,
        providerId: parsed.provider.providerId,
        organizationId: parsed.provider.organizationId,
        domain: parsed.provider.domain,
        claims: parsed.userInfo,
      });
    } catch (error) {
      const who = `provider=${parsed.provider.providerId} user=${parsed.user.id} org=${parsed.provider.organizationId}`;
      if (await isStrictProvider(prismaClient, parsed.provider.providerId)) {
        console.error(`[sso-provisioning] provisioning failed; sign-in refused for a strict provider ${who}`, error);
        throw new APIError('FORBIDDEN', {
          code: SSO_PROVISIONING_FAILED_CODE,
          message: SSO_PROVISIONING_FAILED_MESSAGE,
        });
      }
      console.error(`[sso-provisioning] provisioning failed; sign-in continues ${who}`, error);
    }
  };
};

// the row that this sign-up made has no account, no membership and no session yet
const wasCreatedByThisSignUp = async (
  prismaClient: PrismaClient,
  user: { id: string; createdAt: Date },
): Promise<boolean> => {
  if (!isFreshSignup(user)) return false;
  const [memberCount, sessionCount] = await Promise.all([
    prismaClient.member.count({ where: { userId: user.id } }),
    prismaClient.session.count({ where: { userId: user.id } }),
  ]);
  return memberCount === 0 && sessionCount === 0;
};

const deleteRowOfThisSignUp = async (prismaClient: PrismaClient, user: { id: string; createdAt: Date }) => {
  if (await wasCreatedByThisSignUp(prismaClient, user)) {
    await prismaClient.user.delete({ where: { id: user.id } });
  }
};

const rejectIneligible = async (prismaClient: PrismaClient, user: { id: string; createdAt: Date }): Promise<never> => {
  if ((await prismaClient.account.count({ where: { userId: user.id } })) >= 1) {
    throw linkRefused();
  }
  await deleteRowOfThisSignUp(prismaClient, user);
  throw signUpRefused();
};

const rejectRefusedClaim = async (
  prismaClient: PrismaClient,
  user: { id: string; createdAt: Date },
): Promise<never> => {
  if ((await prismaClient.account.count({ where: { userId: user.id } })) === 0) {
    await deleteRowOfThisSignUp(prismaClient, user);
  }
  throw ssoClaimRefusedError();
};

/** An SSO account may only exist for a verified provider that is on and whose domain covers the user's email, however it came to be. */
export const assertSsoAccountCreationAllowed = async (
  prismaClient: PrismaClient,
  account: unknown,
  isClaimRefused?: SsoClaimRefusedCheck,
): Promise<void> => {
  const { userId, providerId } = AccountRowSchema.parse(account);
  const provider = await prismaClient.ssoProvider.findUnique({ where: { providerId } });
  if (!provider?.organizationId) return;
  const user = await prismaClient.user.findUnique({ where: { id: userId } });
  if (!user) {
    throw signUpRefused();
  }
  const emailDomain = user.email.split('@')[1];
  const unavailable = !ssoProviderCanSignIn(provider) || !emailDomain || !domainMatches(emailDomain, provider);
  if (unavailable) {
    return rejectIneligible(prismaClient, user);
  }
  if (await ssoClaimIsRefused(provider, isClaimRefused)) {
    return rejectRefusedClaim(prismaClient, user);
  }
  const member = await prismaClient.member.findUnique({
    where: { userId_organizationId: { userId, organizationId: provider.organizationId } },
  });
  if (member && !member.deletedAt) return;
  if ((await prismaClient.account.count({ where: { userId } })) >= 1) {
    throw linkRefused();
  }
  if (await wasCreatedByThisSignUp(prismaClient, user)) return;
  // a user row from before this sign-up belongs to somebody: an invitation sends them to accept it by a normal sign-in
  const invited = await hasPendingInvitation(prismaClient, provider.organizationId, user.email);
  throw invited ? linkRefused() : signUpRefused();
};
