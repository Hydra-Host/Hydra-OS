import { PLUGIN_EMAIL_ADDRESS_POLICY } from '@hydrahost/plugin-sdk';
import { Global, Module } from '@nestjs/common';

import { EmailDomainPolicyModule } from './email-domain-policy.module';
import { PluginEmailAddressPolicyAdapter } from './plugin-email-address-policy.adapter';

@Global()
@Module({
  imports: [EmailDomainPolicyModule],
  providers: [{ provide: PLUGIN_EMAIL_ADDRESS_POLICY, useClass: PluginEmailAddressPolicyAdapter }],
  exports: [PLUGIN_EMAIL_ADDRESS_POLICY],
})
export class PluginEmailAddressPolicyModule {}
