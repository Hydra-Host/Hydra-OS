import type { Prisma, PrismaClient } from '@repo/database';
import { APIError } from 'better-auth/api';
import { z } from 'zod';

import { domainMatches } from './sso-gate.ts';

/** A member's assigned role as the gate reads it; the host decides whether it carries owner capability. */
export interface MemberRoleRow {
  rolePermissions: { permission: { resource: string; action: string } }[];
}

const PasswordAuthBodySchema = z.object({
  email: z.string().optional(),
});

const ResetTokenSchema = z.object({
  token: z.string().optional(),
});

const parseResetToken = (input: unknown): string | undefined => {
  const parsed = ResetTokenSchema.safeParse(input);
  return parsed.success ? parsed.data.token : undefined;
};

/** The provider state in which the password gate and the session gate apply. */
const enforcedSsoProviderWhere = {
  enabled: true,
  domainVerifiedAt: { not: null },
} satisfies Prisma.SsoProviderWhereInput;

/** The providers that gate a session. `required` is no condition here, so a strict row without it still refuses. */
export const strictSsoProviderWhere = {
  ...enforcedSsoProviderWhere,
  strict: true,
} satisfies Prisma.SsoProviderWhereInput;

/** The one exemption of strict mode: the named account, by id. A provider that names nobody exempts nobody. */
export const isBreakGlassAccount = (provider: { breakGlassUserId: string | null }, userId: string): boolean =>
  provider.breakGlassUserId !== null && provider.breakGlassUserId === userId;

export const rejectSsoRequiredPasswordAuth = async (
  prismaClient: PrismaClient,
  body: unknown,
  isOwnerCapableRole: (role: MemberRoleRow) => boolean,
): Promise<void> => {
  const parsed = PasswordAuthBodySchema.safeParse(body);
  if (!parsed.success || !parsed.data.email) return;
  const email = parsed.data.email.trim().toLowerCase();
  const emailDomain = email.split('@')[1];
  if (!emailDomain) return;

  const providers = await prismaClient.ssoProvider.findMany({
    where: { ...enforcedSsoProviderWhere, required: true, organizationId: { not: null } },
  });
  const matching = providers.filter((candidate) => domainMatches(emailDomain, candidate));
  const organizationIds = new Set(
    matching.flatMap((candidate) => (candidate.organizationId ? [candidate.organizationId] : [])),
  );
  if (organizationIds.size === 0) return;

  const user = await prismaClient.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) return;

  const members = await prismaClient.member.findMany({
    where: { userId: user.id, organizationId: { in: [...organizationIds] }, deletedAt: null },
    select: {
      organizationId: true,
      assignedRole: {
        select: {
          rolePermissions: { select: { permission: { select: { resource: true, action: true } } } },
        },
      },
    },
  });
  if (members.length === 0) return;

  const exemptByStrictOrganization = new Map<string, boolean>();
  for (const provider of matching) {
    if (!provider.strict || !provider.organizationId) continue;
    const exempt = exemptByStrictOrganization.get(provider.organizationId) ?? false;
    exemptByStrictOrganization.set(provider.organizationId, exempt || isBreakGlassAccount(provider, user.id));
  }
  const isExempt = (member: (typeof members)[number]): boolean =>
    exemptByStrictOrganization.get(member.organizationId) ?? isOwnerCapableRole(member.assignedRole);
  // a strict membership that does not exempt the user blocks, also when another membership exempts
  const blockedByStrict = members.some((member) => exemptByStrictOrganization.get(member.organizationId) === false);
  if (!blockedByStrict && members.some(isExempt)) return;

  throw new APIError('FORBIDDEN', { message: 'Your organization requires SSO sign-in. Use Sign in with SSO.' });
};

/** Resolves a verification identifier the way better-auth's own routes do — hashed storage and secondaryStorage included. */
export type FindVerificationValue = (identifier: string) => Promise<{ value: string } | null>;

/** The user a reset-password request names: the token comes from the body or the query, the owner from its verification row. */
export const findPasswordResetUserId = async (
  body: unknown,
  query: unknown,
  findVerificationValue: FindVerificationValue,
): Promise<string | undefined> => {
  const token = parseResetToken(body) || parseResetToken(query);
  if (!token) return undefined;
  const verification = await findVerificationValue(`reset-password:${token}`);
  return verification?.value;
};

export const rejectSsoRequiredPasswordReset = async (
  prismaClient: PrismaClient,
  body: unknown,
  query: unknown,
  isOwnerCapableRole: (role: MemberRoleRow) => boolean,
  findVerificationValue: FindVerificationValue,
): Promise<{ id: string; email: string } | null> => {
  const userId = await findPasswordResetUserId(body, query, findVerificationValue);
  if (!userId) return null;

  const user = await prismaClient.user.findUnique({ where: { id: userId }, select: { id: true, email: true } });
  if (!user) return null;

  await rejectSsoRequiredPasswordAuth(prismaClient, { email: user.email }, isOwnerCapableRole);
  return user;
};
