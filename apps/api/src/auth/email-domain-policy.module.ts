import { Module } from '@nestjs/common';
import { OrganizationSsoRepositoryModule } from 'src/organizations/sso/organization-sso-repository.module';
import { EmailDomainPolicyService } from './email-domain-policy.service';

@Module({
  imports: [OrganizationSsoRepositoryModule],
  providers: [EmailDomainPolicyService],
  exports: [EmailDomainPolicyService],
})
export class EmailDomainPolicyModule {}
