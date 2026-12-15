import { Module } from '@nestjs/common';
import { RbacModule } from '@repo/auth/rbac';
import { OrganizationRolesController } from 'src/organizations/organization-roles.controller';
import { OrganizationRolesService } from 'src/organizations/organization-roles.service';
import { OrganizationSsoRepositoryModule } from 'src/organizations/sso/organization-sso-repository.module';
import { PrismaClient } from 'src/prisma/prisma.client';
import { HUB_APP_PERMISSIONS, MAIN_APP_SYSTEM_ROLES } from './permissions.constants';

@Module({
  imports: [
    RbacModule.forRoot({
      config: {
        permissions: HUB_APP_PERMISSIONS,
        systemRoles: MAIN_APP_SYSTEM_ROLES,
      },
      prismaClient: { useExisting: PrismaClient },
    }),
    OrganizationSsoRepositoryModule,
  ],
  controllers: [OrganizationRolesController],
  providers: [OrganizationRolesService],
})
export class PermissionsModule {}
