import { PLUGIN_EVENT_BUS, type PluginEventBus } from '@hydrahost/plugin-sdk';
import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { OrganizationMembersQuery } from '@repo/api-client';
import { RbacService, type RolePermissionSource } from '@repo/auth/rbac';
import { OrganizationMembershipRole, type Prisma } from '@repo/database';
import { requireSessionAuth } from 'src/auth/require-session-auth';
import { ContextService, type PermissionIntentHandle } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { EventLogService } from 'src/event-log/event-log.service';
import type { EventLogMetadata } from 'src/event-log/event-log.types';
import { LoggerService } from 'src/logger/logger.service';
import { OrganizationSsoRepository } from 'src/organizations/sso/organization-sso.repository';
import { roleVisibleToTenant } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';
import { recordMemberRoleChanged } from './member-role-changed-event';
import { OrganizationMembershipsRepository } from './organization-members.repository';
import { assertRoleNotLocked, isRoleLockedByIdp } from './sso-role-lock';

const MEMBER_REMOVED = { resource: 'member', action: 'removed', actionKey: 'member.removed' };
const DEFAULT_ORGANIZATION_CHANGED = {
  resource: 'member',
  action: 'default-organization-changed',
  actionKey: 'member.default-organization-changed',
};

interface MemberEvent {
  resource: string;
  action: string;
  actionKey: string;
  membershipId: string;
  email: string;
  metadata?: EventLogMetadata;
}

function projectRole<
  T extends {
    role: OrganizationMembershipRole;
    assignedRoleId: string;
    assignedRole: { name: string } & RolePermissionSource;
  },
>(member: T) {
  const { assignedRole, role: _legacyRole, ...rest } = member;
  const visible = roleVisibleToTenant(assignedRole);
  return {
    ...rest,
    role: assignedRole.name,
    assignedRoleId: visible ? member.assignedRoleId : null,
  };
}

@Injectable()
export class OrganizationMembershipsService {
  constructor(
    private readonly membershipsRepository: OrganizationMembershipsRepository,
    private readonly contextService: ContextService,
    private readonly rbacService: RbacService,
    @Inject(PLUGIN_EVENT_BUS)
    private readonly eventBus: PluginEventBus,
    private readonly eventLog: EventLogService,
    private readonly prisma: PrismaClient,
    private readonly ssoRepository: OrganizationSsoRepository,
    @Logger(OrganizationMembershipsService.name) private readonly logger: LoggerService,
  ) {}

  async create(organizationId: string, userId: string, role: OrganizationMembershipRole) {
    const assignedRoleId = await this.membershipsRepository.requireSystemRoleId(role);
    return this.membershipsRepository.create(organizationId, userId, role, assignedRoleId);
  }

  async getOrganizationMemberships(query: OrganizationMembersQuery) {
    this.contextService.requirePermission('member', 'read');
    const organizationId = this.contextService.organizationId;
    // Loaded once per page, not per member: lock-gate info is a single small row, independent of page size.
    const [result, lockGateInfo] = await Promise.all([
      this.membershipsRepository.findByOrganizationIdPaginated(organizationId, query),
      this.ssoRepository.findLockGateInfo(organizationId),
    ]);
    return {
      ...result,
      data: result.data.map((member) => ({
        ...projectRole(member),
        roleLockedByIdp: isRoleLockedByIdp(member.user.email, lockGateInfo),
      })),
    };
  }

  async getOrganizationMembershipsByUserId(userId: string) {
    return this.membershipsRepository.findByUserId(userId);
  }

  async removeOrganizationMembership(organizationMembershipId: string) {
    const organizationId = this.contextService.organizationId;
    const membership = await this.membershipsRepository.findByIdAndOrganizationId(
      organizationMembershipId,
      organizationId,
    );

    if (!membership) {
      throw new NotFoundException('Organization membership not found');
    }

    const isSelfRemoval = membership.userId === this.contextService.userId;
    // A member leaving needs no permission, but still records an intent: without one the interceptor
    // mints a synthetic row beside the tier 1 evidence, and a failed departure would go unrecorded.
    const handle = isSelfRemoval
      ? this.contextService.pushIntent('member', 'delete', false)
      : this.contextService.requirePermission('member', 'delete');
    const actor = { userId: this.contextService.userId, permissions: this.contextService.permissions };

    // The owner lock makes the role check and the delete one step: an owner grant or transfer cannot land between them.
    const { deletedMembership, targetRole } = await this.rbacService.withOwnerLock(organizationId, async (tx) => {
      const current = await this.membershipsRepository.findByIdAndOrganizationId(
        organizationMembershipId,
        organizationId,
        tx,
      );
      if (!current) {
        throw new NotFoundException('Organization membership not found');
      }
      this.rbacService.assertOrdinaryMemberActionAllowed(actor, current);

      const deleted = await this.membershipsRepository.delete(organizationMembershipId, tx);
      await this.recordEvent(tx, {
        ...MEMBER_REMOVED,
        membershipId: organizationMembershipId,
        email: deleted.user.email,
        metadata: { userId: deleted.userId },
      });
      return {
        deletedMembership: deleted,
        targetRole: current.assignedRole.name,
      };
    });
    this.supersede(handle);

    const audit = this.contextService.buildAuditPayload();
    this.logger.log(
      `Member ${deletedMembership.userId} (membership=${organizationMembershipId}, role=${targetRole}) removed from org ${deletedMembership.organizationId} | actor=${audit.triggeredByEmail} (${audit.triggeredBy})`,
    );

    this.eventBus.emit('member.removed', {
      organizationId: deletedMembership.organizationId,
      userId: deletedMembership.userId,
      email: deletedMembership.user.email,
    });

    const lockGateInfo = await this.ssoRepository.findLockGateInfo(organizationId);
    return {
      ...projectRole(deletedMembership),
      roleLockedByIdp: isRoleLockedByIdp(deletedMembership.user.email, lockGateInfo),
    };
  }

  async getOrganizationMembershipById(memberId: string) {
    this.contextService.requirePermission('member', 'read');
    const organizationId = this.contextService.organizationId;
    const membership = await this.membershipsRepository.findByIdAndOrganizationIdLean(memberId, organizationId);

    if (!membership) {
      throw new NotFoundException('Organization membership not found');
    }

    return projectRole(membership);
  }

  async updateOrganizationMembershipRole(organizationMembershipId: string, data: { role: OrganizationMembershipRole }) {
    const handle = this.contextService.requirePermission('member', 'change-role');
    const organizationId = this.contextService.organizationId;

    const target = await this.membershipsRepository.findByIdAndOrganizationId(organizationMembershipId, organizationId);
    if (!target) {
      throw new NotFoundException('Organization membership not found');
    }
    // Reused below to label the response, so a locked member's role-change attempt and its
    // eventual read agree on the same snapshot instead of racing a second provider query.
    const lockGateInfo = await this.ssoRepository.findLockGateInfo(organizationId);
    assertRoleNotLocked(target.user.email, lockGateInfo);

    const roleId = await this.membershipsRepository.requireSystemRoleId(data.role);
    // The emit is handed to RbacService rather than run here, so this endpoint and the roles-service
    // one it shares `member.role-changed` with each produce exactly one row, inside the same transaction.
    await this.rbacService.assignRoleToMember(
      organizationId,
      organizationMembershipId,
      roleId,
      {
        userId: this.contextService.userId,
        permissions: this.contextService.permissions,
      },
      (tx, { previousRoleIdByMemberId }) =>
        this.emitRoleChanged(
          tx,
          organizationMembershipId,
          roleId,
          previousRoleIdByMemberId.get(organizationMembershipId),
        ),
    );
    this.supersede(handle);
    const updated = await this.membershipsRepository.findByIdAndOrganizationId(
      organizationMembershipId,
      organizationId,
    );
    if (!updated) {
      throw new NotFoundException('Organization membership not found');
    }
    return { ...projectRole(updated), roleLockedByIdp: isRoleLockedByIdp(updated.user.email, lockGateInfo) };
  }

  async getOrganizationMembershipByUserIdAndOrganizationId(userId: string) {
    const organizationId = this.contextService.organizationId;
    const membership = await this.membershipsRepository.findByUserIdAndOrganizationId(userId, organizationId);

    if (!membership) {
      throw new NotFoundException('Organization membership not found');
    }

    return membership;
  }

  /** fromOrganizationId is the membership that held isDefaultOrg before this call, not the session's
   *  active org — those can differ, so the repository reads it before clearing the flag and hands it back. */
  async setDefaultOrganization(userId: string, organizationId: string) {
    requireSessionAuth(this.contextService);
    const email = this.contextService.email;
    const membership = await this.prisma.$transaction(async (tx) => {
      const result = await this.membershipsRepository.setDefaultOrganization(userId, organizationId, tx);
      if (!result) return null;
      if (result.changed) {
        await this.recordEvent(tx, {
          ...DEFAULT_ORGANIZATION_CHANGED,
          membershipId: result.member.id,
          email,
          metadata: { userId, fromOrganizationId: result.previousOrganizationId, toOrganizationId: organizationId },
        });
      }
      return result.member;
    });
    if (!membership) {
      throw new NotFoundException('Organization membership not found');
    }
    return {
      userId: membership.userId,
      organizationId: membership.organizationId,
      role: membership.assignedRole.name,
      isDefaultOrg: membership.isDefaultOrg ?? true,
    };
  }

  async getMembersForAnOrganization(organizationId: string) {
    return this.membershipsRepository.findByOrganizationId(organizationId);
  }

  /** Delegates to the shared member-role-changed writer so this endpoint, the roles-service
   *  assignment path, and SSO's re-sync all produce the identical EVIDENCE row shape. */
  private async emitRoleChanged(
    tx: Prisma.TransactionClient,
    membershipId: string,
    roleId: string,
    previousRoleId: string | undefined,
  ): Promise<void> {
    await recordMemberRoleChanged(this.eventLog, tx, {
      organizationId: this.contextService.organizationId,
      membershipId,
      roleId,
      previousRoleId,
      actor: this.contextService.actorFields(),
      request: this.contextService.requestFields(),
      requestId: this.contextService.requestId ?? null,
    });
  }

  /** The membership id is the target because it is what the endpoint addresses; `userId` rides in metadata
   *  because a membership id dies with the membership, and re-inviting the same person mints a new one. */
  private recordEvent(tx: Prisma.TransactionClient, event: MemberEvent): Promise<void> {
    return this.eventLog.recordInTransaction(tx, {
      organizationId: this.contextService.organizationId,
      tier: 'EVIDENCE',
      durability: 'ATOMIC',
      resource: event.resource,
      action: event.action,
      actionKey: event.actionKey,
      ...this.contextService.actorFields(),
      ...this.contextService.requestFields(),
      targetId: event.membershipId,
      targetLabel: event.email,
      outcome: 'SUCCEEDED',
      requestId: this.contextService.requestId ?? null,
      ...(event.metadata ? { metadata: event.metadata } : {}),
    });
  }

  /** Called after the mutation resolves: a rollback leaves the handle pending so tier 2 records the failure. */
  private supersede(handle: PermissionIntentHandle | undefined): void {
    if (handle) this.contextService.finalizeIntents([handle]);
  }
}
