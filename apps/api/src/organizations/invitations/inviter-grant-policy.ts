import { Injectable } from '@nestjs/common';
import { RbacResolverService, RbacService, type RolePermissionSource } from '@repo/auth/rbac';
import type { Prisma } from '@repo/database';
import { OrganizationInvitationsRepository } from './organization-invitations.repository';

/** Shared by every path that turns a pending invitation into a membership. */
@Injectable()
export class InviterGrantPolicy {
  constructor(
    private readonly repository: OrganizationInvitationsRepository,
    private readonly rbacService: RbacService,
    private readonly rbacResolver: RbacResolverService,
  ) {}

  /** An inviter with no membership row is an operator who issued the invitation from outside the organization. */
  async canStillGrant(
    invitation: { inviterId: string; organizationId: string },
    role: RolePermissionSource,
    tx: Prisma.TransactionClient,
  ): Promise<boolean> {
    const membership = await this.repository.findInviterMembership(invitation.inviterId, invitation.organizationId, tx);
    if (!membership) return true;
    if (membership.deletedAt || this.rbacService.userIsBanned(membership.user)) return false;

    const inviterPermissions = await this.rbacResolver.resolveEffectivePermissions(
      membership.assignedRoleId,
      { operatorAudience: true },
      tx,
    );
    if (!inviterPermissions.has('invitation:create')) return false;
    return this.rbacService.canAssignRoleBy(role, inviterPermissions, true);
  }
}
