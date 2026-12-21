import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { OrganizationSsoRepository } from './organization-sso.repository';
import { SSO_RESERVED_CLAIMS, SsoClaimRules, ssoReservedClaimsFromEnv } from './sso-claim-rules';

// Split out so AuthClientModule can depend on it without a cycle, same as SsoRoleMappingModule.
// it also holds the reserved claim rule, so AuthClientModule can use it without a cycle.
@Module({
  imports: [PrismaModule],
  providers: [
    OrganizationSsoRepository,
    SsoClaimRules,
    { provide: SSO_RESERVED_CLAIMS, useFactory: () => ssoReservedClaimsFromEnv() },
  ],
  exports: [OrganizationSsoRepository, SsoClaimRules],
})
export class OrganizationSsoRepositoryModule {}
