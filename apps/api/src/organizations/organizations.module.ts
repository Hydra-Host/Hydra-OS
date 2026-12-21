import { forwardRef, Module } from '@nestjs/common';
import { AuthClientModule } from 'src/auth/auth-client.module';
import { EmailDomainPolicyModule } from 'src/auth/email-domain-policy.module';
import { RedisModule } from 'src/common/redis';
import { DeploymentsModule } from 'src/deployments/deployments.module';
import { WebhookModule } from 'src/webhook/webhook.module';
import { EmailModule } from '../email/email.module';
import { PrismaModule } from '../prisma/prisma.module';
import { OrganizationApiKeysModule } from './api-keys/organization-api-keys.module';
import { OrganizationInvitationsController } from './invitations/organization-invitations.controller';
import { OrganizationInvitationsService } from './invitations/organization-invitations.service';
import { OrganizationMembershipsController } from './members/organization-members.controller';
import { OrganizationMembershipsService } from './members/organization-members.service';
import { MembershipCoreModule } from './membership-core.module';
import { OrganizationsController } from './organizations.controller';
import { OrganizationsRepository } from './organizations.repository';
import { OrganizationsService } from './organizations.service';
import { ORGANIZATIONS_SERVICE } from './organizations.tokens';
import { OrganizationServiceUsersModule } from './service-users/organization-service-users.module';
import { OPERATOR_SSO_SEEDED_ROLE_MAPPINGS, operatorSsoMappingsFromEnv } from './sso/operator-sso-seed';
import { OrganizationSsoRepositoryModule } from './sso/organization-sso-repository.module';
import { OrganizationSsoController } from './sso/organization-sso.controller';
import { OrganizationSsoService } from './sso/organization-sso.service';
import { SsoDiscoveryBudget } from './sso/sso-discovery-budget';
import { SsoDomainCheckThrottleGuard } from './sso/sso-domain-check.guard';
import { DnsSsoDomainTxtResolver, SSO_DOMAIN_TXT_RESOLVER } from './sso/sso-domain-txt-resolver';
import { SsoProviderWriteThrottleGuard } from './sso/sso-provider-write.guard';
import { SsoRoleMappingModule } from './sso/sso-role-mapping.module';
import { SsoVerifyDomainThrottleGuard } from './sso/sso-verify-domain.guard';
import { OrganizationWebhooksController } from './webhooks/organization-webhooks.controller';
import { OrganizationWebhooksService } from './webhooks/organization-webhooks.service';

@Module({
  imports: [
    PrismaModule,
    EmailModule,
    forwardRef(() => DeploymentsModule),
    WebhookModule,
    AuthClientModule,
    EmailDomainPolicyModule,
    MembershipCoreModule,
    SsoRoleMappingModule,
    OrganizationSsoRepositoryModule,
    RedisModule,
    OrganizationApiKeysModule,
    OrganizationServiceUsersModule,
  ],
  controllers: [
    OrganizationMembershipsController,
    OrganizationInvitationsController,
    OrganizationWebhooksController,
    OrganizationSsoController,
    OrganizationsController,
  ],
  providers: [
    OrganizationsService,
    {
      provide: ORGANIZATIONS_SERVICE,
      useExisting: OrganizationsService,
    },
    OrganizationsRepository,
    OrganizationMembershipsService,
    OrganizationInvitationsService,
    OrganizationWebhooksService,
    OrganizationSsoService,
    SsoDomainCheckThrottleGuard,
    SsoVerifyDomainThrottleGuard,
    SsoProviderWriteThrottleGuard,
    SsoDiscoveryBudget,
    { provide: SSO_DOMAIN_TXT_RESOLVER, useClass: DnsSsoDomainTxtResolver },
    { provide: OPERATOR_SSO_SEEDED_ROLE_MAPPINGS, useFactory: () => operatorSsoMappingsFromEnv() },
  ],
  exports: [
    OrganizationsService,
    ORGANIZATIONS_SERVICE,
    OrganizationMembershipsService,
    OrganizationInvitationsService,
    OrganizationWebhooksService,
  ],
})
export class OrganizationsModule {}
