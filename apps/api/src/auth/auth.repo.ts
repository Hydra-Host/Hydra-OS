import { Injectable } from '@nestjs/common';
import { strictSsoProviderWhere } from '@repo/sso';
import { PrismaClient } from 'src/prisma/prisma.client';
import type { StrictSsoGate } from './identity-guards';

@Injectable()
export class AuthRepository {
  constructor(private readonly prismaService: PrismaClient) {}

  async findOrganizationMember(userId: string, organizationId: string) {
    return await this.prismaService.member.findFirst({
      where: {
        organizationId,
        userId,
        deletedAt: null,
      },
      include: {
        user: true,
        organization: {
          include: {
            members: { where: { deletedAt: null } },
          },
        },
      },
    });
  }

  findSessionWithUser(sessionId: string) {
    return this.prismaService.session.findUnique({ where: { id: sessionId }, include: { user: true } });
  }

  findStrictSsoGate(organizationId: string): Promise<StrictSsoGate | null> {
    return this.prismaService.ssoProvider.findFirst({
      where: { organizationId, ...strictSsoProviderWhere },
      select: { providerId: true, breakGlassUserId: true, sessionsValidFrom: true },
    });
  }
}
