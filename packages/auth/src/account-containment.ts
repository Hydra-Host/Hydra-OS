import type { Prisma } from '@repo/database';
import { SEEDED_SERVICE_USER_EMAILS } from './seeded-service-users.ts';
import { SERVICE_USER_PLATFORM_DISABLED_REASON } from './service-user-ban-reasons.ts';

export type ContainmentClient = Pick<Prisma.TransactionClient, 'user' | 'member' | 'apiKey' | 'session'>;

export interface ContainUserInput {
  userId: string;
  banReason: string | null;
  banExpires: Date | null;
}

export interface ContainedUser {
  outcome: 'contained' | 'not_found' | 'seeded_refused';
  sessionTokens: Array<{ userId: string; token: string }>;
  apiKeyIds: string[];
  serviceUserIds: string[];
  skippedServiceUserIds: string[];
  unattributedServiceUserIds: string[];
}

function emptyResult(outcome: ContainedUser['outcome']): ContainedUser {
  return {
    outcome,
    sessionTokens: [],
    apiKeyIds: [],
    serviceUserIds: [],
    skippedServiceUserIds: [],
    unattributedServiceUserIds: [],
  };
}

// the cascade only reaches service users in an organization where the banned user is a live member: staff create
// service users inside customer organizations, so an unbound cascade would disable other tenants' automation
export async function containUser(tx: ContainmentClient, input: ContainUserInput): Promise<ContainedUser> {
  const { userId, banReason, banExpires } = input;

  const target = await tx.user.findUnique({ where: { id: userId }, select: { id: true, email: true } });
  if (!target) return emptyResult('not_found');
  if (SEEDED_SERVICE_USER_EMAILS.has(target.email)) return emptyResult('seeded_refused');

  await tx.user.updateMany({ where: { id: userId }, data: { banned: true, banReason, banExpires } });

  const memberships = await tx.member.findMany({
    where: { userId, deletedAt: null },
    select: { organizationId: true },
  });
  const organizationIds = new Set(memberships.map((membership) => membership.organizationId));

  const created = await tx.user.findMany({
    where: { kind: 'Service', createdByUserId: userId },
    select: { id: true, members: { where: { deletedAt: null }, select: { organizationId: true } } },
  });
  const serviceUserIds: string[] = [];
  const skippedServiceUserIds: string[] = [];
  for (const serviceUser of created) {
    const inBound = serviceUser.members.some((member) => organizationIds.has(member.organizationId));
    (inBound ? serviceUserIds : skippedServiceUserIds).push(serviceUser.id);
  }

  if (serviceUserIds.length > 0) {
    await tx.user.updateMany({
      where: { id: { in: serviceUserIds } },
      data: { banned: true, banReason: SERVICE_USER_PLATFORM_DISABLED_REASON, banExpires: null },
    });
  }

  const unattributedServiceUserIds =
    organizationIds.size === 0
      ? []
      : (
          await tx.user.findMany({
            where: {
              kind: 'Service',
              createdByUserId: null,
              email: { notIn: [...SEEDED_SERVICE_USER_EMAILS] },
              members: { some: { deletedAt: null, organizationId: { in: [...organizationIds] } } },
            },
            select: { id: true },
          })
        ).map((row) => row.id);

  const affectedUserIds = [userId, ...serviceUserIds];

  const enabledKeys = await tx.apiKey.findMany({
    where: { userId: { in: affectedUserIds }, enabled: true },
    select: { id: true },
  });
  const apiKeyIds = enabledKeys.map((key) => key.id);
  if (apiKeyIds.length > 0) {
    await tx.apiKey.updateMany({ where: { id: { in: apiKeyIds } }, data: { enabled: false } });
  }

  const sessionTokens = await tx.session.findMany({
    where: { userId: { in: affectedUserIds } },
    select: { userId: true, token: true },
  });
  await tx.session.deleteMany({ where: { userId: { in: affectedUserIds } } });

  return {
    outcome: 'contained',
    sessionTokens,
    apiKeyIds,
    serviceUserIds,
    skippedServiceUserIds,
    unattributedServiceUserIds,
  };
}

export const BULK_BAN_FAILED_MESSAGE = 'Ban failed';
export const BULK_BAN_ACTIVITY_NOT_RECORDED_MESSAGE = 'Banned, but the activity record was not written';

export interface BulkBanResult {
  userId: string;
  outcome: 'banned' | 'not_found' | 'refused' | 'failed';
  message: string | null;
  skippedServiceUserIds: string[];
  unattributedServiceUserIds: string[];
}

const BULK_OUTCOME: Record<ContainedUser['outcome'], BulkBanResult['outcome']> = {
  contained: 'banned',
  not_found: 'not_found',
  seeded_refused: 'refused',
};

export interface ContainUsersHooks {
  contain: (userId: string) => Promise<ContainedUser>;
  afterContained: (userId: string, contained: ContainedUser) => Promise<void>;
  onError: (userId: string, error: unknown, stage: 'contain' | 'after') => void;
}

// failed means the containment transaction did not commit; a rejection after it keeps the user banned
export async function containUsers(userIds: readonly string[], hooks: ContainUsersHooks): Promise<BulkBanResult[]> {
  const results: BulkBanResult[] = [];
  for (const userId of userIds) {
    let contained: ContainedUser;
    try {
      contained = await hooks.contain(userId);
    } catch (error) {
      hooks.onError(userId, error, 'contain');
      results.push({
        userId,
        outcome: 'failed',
        message: BULK_BAN_FAILED_MESSAGE,
        skippedServiceUserIds: [],
        unattributedServiceUserIds: [],
      });
      continue;
    }

    let message: string | null = null;
    if (contained.outcome === 'contained') {
      try {
        await hooks.afterContained(userId, contained);
      } catch (error) {
        hooks.onError(userId, error, 'after');
        message = BULK_BAN_ACTIVITY_NOT_RECORDED_MESSAGE;
      }
    }
    results.push({
      userId,
      outcome: BULK_OUTCOME[contained.outcome],
      message,
      skippedServiceUserIds: contained.skippedServiceUserIds,
      unattributedServiceUserIds: contained.unattributedServiceUserIds,
    });
  }
  return results;
}

export function groupSessionTokensByOwner(tokens: ContainedUser['sessionTokens']): Map<string, string[]> {
  const byOwner = new Map<string, string[]>();
  for (const { userId, token } of tokens) {
    byOwner.set(userId, [...(byOwner.get(userId) ?? []), token]);
  }
  return byOwner;
}

export function containmentAuditDetail(
  contained: ContainedUser,
  { banReason, banExpires, bulk }: { banReason: string | null; banExpires: Date | null; bulk: boolean },
) {
  return {
    reason: banReason,
    banExpires: banExpires?.toISOString() ?? null,
    sessionsRevoked: contained.sessionTokens.length,
    apiKeyIds: contained.apiKeyIds,
    serviceUsersBanned: contained.serviceUserIds,
    serviceUsersSkipped: contained.skippedServiceUserIds,
    serviceUsersUnattributed: contained.unattributedServiceUserIds,
    ...(bulk ? { bulk: true } : {}),
  };
}
