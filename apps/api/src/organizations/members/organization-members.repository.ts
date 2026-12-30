import { Injectable } from '@nestjs/common';
import type { OrganizationMembersQuery } from '@repo/api-client';
import { requireSystemRoleId } from '@repo/auth/rbac';
import { humanUserWhere, Member, OrganizationMembershipRole, Prisma } from '@repo/database';
import { PaginatedResult, paginateQuery } from '@repo/database/pagination';
import { PrismaClient } from 'src/prisma/prisma.client';
import { membersPaginationConfig } from './organization-members.pagination';

const publicUserSelect = {
  id: true,
  email: true,
  name: true,
  image: true,
} satisfies Prisma.UserSelect;

type PublicUser = Prisma.UserGetPayload<{ select: typeof publicUserSelect }>;

type RoleSummary = {
  id: string;
  name: string;
  slug: string;
  isSystem: boolean;
  rolePermissions: { permission: { resource: string; action: string } }[];
};

const roleSummarySelect = {
  id: true,
  name: true,
  slug: true,
  isSystem: true,
  rolePermissions: {
    select: { permission: { select: { resource: true, action: true } } },
  },
} satisfies Prisma.OrganizationMemberRoleSelect;

@Injectable()
export class OrganizationMembershipsRepository {
  constructor(private readonly prisma: PrismaClient) {}

  create(
    organizationId: string,
    userId: string,
    role: OrganizationMembershipRole,
    assignedRoleId: string,
    tx?: Prisma.TransactionClient,
  ) {
    const executor = tx ?? this.prisma;
    return executor.member.upsert({
      where: { userId_organizationId: { userId, organizationId } },
      create: { organizationId, userId, role, assignedRoleId },
      update: { role, assignedRoleId, deletedAt: null },
    });
  }

  countLiveOwnedOrganizations(userId: string, ownerRoleId: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).member.count({
      where: { userId, assignedRoleId: ownerRoleId, deletedAt: null, organization: { deletedAt: null } },
    });
  }

  findByOrganizationId(organizationId: string) {
    return this.prisma.member.findMany({
      where: { organizationId, deletedAt: null, user: humanUserWhere },
      include: { user: { select: publicUserSelect } },
    });
  }

  findByOrganizationIdPaginated(
    organizationId: string,
    query: OrganizationMembersQuery,
  ): Promise<PaginatedResult<Member & { user: PublicUser; assignedRole: RoleSummary }>> {
    const { ownerTransferEligible, excludeMemberId, ...paginationQuery } = query;
    const eligibilityWhere: Prisma.MemberWhereInput = ownerTransferEligible
      ? {
          assignedRole: {
            rolePermissions: {
              none: {
                permission: {
                  resource: 'organization',
                  action: 'manage-owners',
                },
              },
            },
          },
          user: {
            ...humanUserWhere,
            OR: [{ banned: false }, { banExpires: { lte: new Date() } }],
          },
        }
      : { user: humanUserWhere };
    return paginateQuery<Member & { user: PublicUser; assignedRole: RoleSummary }>(
      this.prisma.member as any,
      paginationQuery,
      membersPaginationConfig,
      {
        where: {
          organizationId,
          deletedAt: null,
          ...(excludeMemberId ? { id: { not: excludeMemberId } } : {}),
          ...eligibilityWhere,
        },
        include: {
          user: { select: publicUserSelect },
          assignedRole: { select: roleSummarySelect },
        },
      },
    );
  }

  findByUserId(userId: string) {
    return this.prisma.member.findMany({
      where: { userId, deletedAt: null },
      include: {
        organization: {
          select: {
            id: true,
            name: true,
            tenantType: true,
          },
        },
      },
    });
  }

  requireSystemRoleId(role: OrganizationMembershipRole) {
    return requireSystemRoleId(this.prisma, role);
  }

  findByIdAndOrganizationId(memberId: string, organizationId: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).member.findUnique({
      where: {
        id: memberId,
        organizationId,
        deletedAt: null,
        user: humanUserWhere,
      },
      include: {
        organization: true,
        user: true,
        assignedRole: { select: roleSummarySelect },
      },
    });
  }

  findByIdAndOrganizationIdLean(memberId: string, organizationId: string) {
    return this.prisma.member.findUnique({
      where: {
        id: memberId,
        organizationId,
        deletedAt: null,
        user: humanUserWhere,
      },
      include: {
        assignedRole: { select: roleSummarySelect },
      },
    });
  }

  findByUserIdAndOrganizationId(userId: string, organizationId: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).member.findFirst({
      where: {
        userId,
        organizationId,
        deletedAt: null,
      },
    });
  }

  findByUserIdAndOrganizationIdIncludingRemoved(userId: string, organizationId: string, tx?: Prisma.TransactionClient) {
    return (tx ?? this.prisma).member.findUnique({
      where: { userId_organizationId: { userId, organizationId } },
    });
  }

  delete(memberId: string, tx?: Prisma.TransactionClient) {
    const executor = tx ?? this.prisma;
    return executor.member.update({
      where: { id: memberId },
      data: { deletedAt: new Date() },
      include: {
        user: { select: publicUserSelect },
        organization: true,
        assignedRole: { select: roleSummarySelect },
      },
    });
  }

  /** Changes only `assignedRoleId`, leaving the legacy `role` enum as-is — the same convention the
   *  invitation/SSO-domain-match paths already use when assigning a role outside the enum's four values. */
  updateAssignedRole(memberId: string, assignedRoleId: string, tx?: Prisma.TransactionClient) {
    const executor = tx ?? this.prisma;
    return executor.member.update({ where: { id: memberId }, data: { assignedRoleId } });
  }

  async updateRole(memberId: string, role: OrganizationMembershipRole) {
    const assignedRoleId = await requireSystemRoleId(this.prisma, role);
    return this.prisma.member.update({
      where: { id: memberId, deletedAt: null },
      data: { role, assignedRoleId },
      include: {
        user: { select: publicUserSelect },
        assignedRole: { select: roleSummarySelect },
      },
    });
  }

  /** Reads the previous isDefaultOrg holder immediately before clearing it, in the same function that
   *  owns that predicate — the only way a caller can learn what the flag held before this flip. */
  setDefaultOrganization(userId: string, organizationId: string, tx?: Prisma.TransactionClient) {
    const run = async (executor: Prisma.TransactionClient) => {
      // Two overlapping calls for one user would each clear the old flag and then each set their own.
      await executor.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`member_default_org:${userId}`}))`;
      const target = await executor.member.findFirst({ where: { userId, organizationId, deletedAt: null } });
      if (!target) return null;
      const previous = await executor.member.findFirst({
        where: { userId, isDefaultOrg: true },
        orderBy: { createdAt: 'asc' },
        select: { organizationId: true },
      });
      const cleared = await executor.member.updateMany({
        where: { userId, isDefaultOrg: true },
        data: { isDefaultOrg: null },
      });
      await executor.member.update({
        where: { id: target.id },
        data: { isDefaultOrg: true },
      });
      const member = await executor.member.findFirst({
        where: { userId, organizationId, deletedAt: null },
        include: { assignedRole: { select: roleSummarySelect } },
      });
      if (!member) return null;
      // A user can hold several flagged rows; only a target that was the single flagged row left the default as it was.
      const changed = !(target.isDefaultOrg === true && cleared.count === 1);
      return { member, previousOrganizationId: previous?.organizationId ?? null, changed };
    };
    return tx ? run(tx) : this.prisma.$transaction(run);
  }
}
