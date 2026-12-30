import { ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { Invitation, InvitationWithOrganization, PaginationMeta, User } from '@repo/api-client';
import { type SecondaryStorage } from '@repo/auth';
import { Prisma, UserKind } from '@repo/database';
import { paginateArray } from '@repo/database/pagination';
import { requireSessionAuth } from 'src/auth/require-session-auth';
import { ContextService } from 'src/common/context/context.service';
import { Logger } from 'src/common/decorators/logger.decorator';
import { getErrorMessage } from 'src/common/error-utils';
import { LoggerService } from 'src/logger/logger.service';
import { OrganizationInvitationsService } from 'src/organizations/invitations/organization-invitations.service';
import { roleVisibleToTenant } from 'src/permissions/permissions.constants';
import { PrismaClient } from 'src/prisma/prisma.client';

// ts-rest does not strip responses — this select is the actual runtime guard against leaking internal account state.
const USER_PROFILE_SELECT = {
  id: true,
  email: true,
  firstName: true,
  lastName: true,
  name: true,
  image: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.UserSelect;

@Injectable()
export class UsersService {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly contextService: ContextService,
    private readonly invitationsService: OrganizationInvitationsService,
    @Inject('AUTH_SESSION_CACHE') private readonly sessionCache: SecondaryStorage | null,
    @Logger(UsersService.name) private readonly logger: LoggerService,
  ) {}

  async findUserById(id: string, include?: Prisma.UserInclude) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include,
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    return user;
  }

  // Explicit field pick — ts-rest does not strip responses, so this is the runtime guard against serializing undeclared fields.
  async getAuthenticatedUser(id: string): Promise<User> {
    const user = await this.findUserById(id);
    return {
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified,
      name: user.name,
      image: user.image,
      createdAt: user.createdAt,
      // updatedAt is nullable in the DB (rows predating @updatedAt); the contract promises a date.
      updatedAt: user.updatedAt ?? user.createdAt,
      role: user.role,
      banned: user.banned,
      banReason: user.banReason,
      banExpires: user.banExpires,
    };
  }

  // Email deliberately not updatable — it's the account identifier/password-reset target and there is no verified change-email flow.
  async updateUser(id: string, data: { firstName?: string; lastName?: string }) {
    requireSessionAuth(this.contextService);
    const current = await this.prisma.user.findUnique({ where: { id }, select: { kind: true } });
    if (!current) {
      throw new NotFoundException('User not found');
    }
    if (current.kind === UserKind.Service) {
      throw new ForbiddenException("A service user's name cannot be changed");
    }

    const names: Prisma.UserUpdateInput = {};
    if (data.firstName !== undefined) names.firstName = data.firstName;
    if (data.lastName !== undefined) names.lastName = data.lastName;
    const renamed = data.firstName !== undefined || data.lastName !== undefined;

    const user = await this.prisma.$transaction(async (tx) => {
      // This write takes the row lock, so the display name is built from names that no overlapping update can change.
      const stored = await tx.user.update({
        where: { id },
        data: names,
        select: USER_PROFILE_SELECT,
      });
      if (!renamed) return stored;
      const name = [stored.firstName ?? '', stored.lastName ?? ''].filter(Boolean).join(' ') || null;
      return tx.user.update({ where: { id }, data: { name }, select: USER_PROFILE_SELECT });
    });
    await this.refreshUserSessions(id);
    return user;
  }

  async refreshUserSessions(userId: string): Promise<void> {
    if (!this.sessionCache) return;

    try {
      const sessionList = (await this.sessionCache.get(`active-sessions-${userId}`)) as
        | { token: string; expiresAt: number }[]
        | null;
      if (!sessionList?.length) return;

      const user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user) return;

      const now = Date.now();

      await Promise.all(
        sessionList
          .filter((s) => s.expiresAt > now)
          .map(async ({ token }) => {
            const entry = (await this.sessionCache!.get(token)) as {
              session: { expiresAt: string };
            } | null;
            if (!entry?.session) return;

            const ttl = Math.floor((new Date(entry.session.expiresAt).getTime() - now) / 1000);
            if (ttl <= 0) return;

            await this.sessionCache!.set(token, JSON.stringify({ session: entry.session, user }), ttl);
          }),
      );
    } catch (error) {
      this.logger.warn(`Failed to refresh session cache for user ${userId}: ${getErrorMessage(error)}`);
    }
  }

  async listPendingInvitationsForUser(email: string): Promise<InvitationWithOrganization[]> {
    const normalizedEmail = email.trim().toLowerCase();
    // Better Auth never flips status to 'expired' — must exclude past-expiresAt invites here
    const invitations = await this.prisma.invitation.findMany({
      where: {
        email: { equals: normalizedEmail, mode: 'insensitive' },
        status: 'pending',
        expiresAt: { gt: new Date() },
      },
      include: {
        organization: { select: { name: true } },
        assignedRole: {
          select: {
            name: true,
            rolePermissions: {
              select: { permission: { select: { resource: true, action: true } } },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return invitations.map((inv) => {
      const roleVisible = roleVisibleToTenant(inv.assignedRole);
      return {
        id: inv.id,
        email: inv.email,
        inviterId: inv.inviterId,
        organizationId: inv.organizationId,
        role: inv.assignedRole.name,
        roleId: roleVisible ? inv.assignedRoleId : null,
        status: inv.status as 'pending',
        createdAt: inv.createdAt,
        expiresAt: inv.expiresAt,
        organizationName: inv.organization.name,
      };
    });
  }

  async listPendingInvitationsForUserPaginated(
    email: string,
    query: { page?: number; pageSize?: number },
  ): Promise<{ data: InvitationWithOrganization[]; meta: PaginationMeta }> {
    const all = await this.listPendingInvitationsForUser(email);
    return paginateArray(all, query, { searchableFields: [] });
  }

  acceptInvitationForUser(invitationId: string): Promise<Invitation> {
    return this.invitationsService.acceptInvitation(invitationId);
  }

  rejectInvitationForUser(invitationId: string): Promise<Invitation> {
    return this.invitationsService.rejectInvitation(invitationId);
  }
}
