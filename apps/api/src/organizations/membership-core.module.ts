import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { InviterGrantPolicy } from './invitations/inviter-grant-policy';
import { OrganizationInvitationsRepository } from './invitations/organization-invitations.repository';
import { OrganizationMembershipsRepository } from './members/organization-members.repository';

@Module({
  imports: [PrismaModule],
  providers: [OrganizationInvitationsRepository, OrganizationMembershipsRepository, InviterGrantPolicy],
  exports: [OrganizationInvitationsRepository, OrganizationMembershipsRepository, InviterGrantPolicy],
})
export class MembershipCoreModule {}
