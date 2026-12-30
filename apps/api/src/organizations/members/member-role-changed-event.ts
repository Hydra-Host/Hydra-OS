import { MEMBER_ROLE_CHANGED_EVENT, memberRoleChangedFields } from '@repo/auth/role-evidence';
import type { Prisma, RequestSource } from '@repo/database';
import type { RequestFields } from 'src/common/context/context.service';
import type { EventLogService } from 'src/event-log/event-log.service';
import type { EventLogMetadata } from 'src/event-log/event-log.types';

/** apiKeyId/apiKeyLabel are optional so a caller with no api-key concept (SSO's pinned SYSTEM
 *  actor) can omit them entirely rather than writing explicit nulls. */
export interface MemberRoleChangedActor {
  actorType: RequestSource;
  actorId: string | null;
  actorLabel: string | null;
  apiKeyId?: string | null;
  apiKeyLabel?: string | null;
}

export interface MemberRoleChangedEvent {
  organizationId: string;
  membershipId: string;
  roleId: string;
  /** The role the membership held before the change; absent when the membership was created with the role. */
  previousRoleId?: string | null;
  actor: MemberRoleChangedActor;
  request?: RequestFields;
  requestId: string | null;
  metadata?: EventLogMetadata;
}

/** Single EVIDENCE producer for a membership's role change, shared by the ordinary role-edit
 *  endpoints and SSO's own re-sync path so they can't drift into separate hand-maintained copies. */
export async function recordMemberRoleChanged(
  eventLog: EventLogService,
  tx: Prisma.TransactionClient,
  event: MemberRoleChangedEvent,
): Promise<void> {
  const member = await tx.member.findUniqueOrThrow({
    where: { id: event.membershipId },
    select: { userId: true, user: { select: { email: true } } },
  });
  const target = memberRoleChangedFields(member, event.roleId, event.previousRoleId);

  await eventLog.recordInTransaction(tx, {
    organizationId: event.organizationId,
    tier: 'EVIDENCE',
    durability: 'ATOMIC',
    ...MEMBER_ROLE_CHANGED_EVENT,
    ...event.actor,
    ...(event.request ?? {}),
    targetId: event.membershipId,
    targetLabel: target.targetLabel,
    outcome: 'SUCCEEDED',
    requestId: event.requestId,
    metadata: { ...target.metadata, ...event.metadata },
  });
}
