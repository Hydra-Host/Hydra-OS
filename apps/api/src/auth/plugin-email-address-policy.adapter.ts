import type { PluginEmailAddressPolicy } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';

import { EmailDomainPolicyService } from './email-domain-policy.service';

@Injectable()
export class PluginEmailAddressPolicyAdapter implements PluginEmailAddressPolicy {
  constructor(@Inject(EmailDomainPolicyService) private readonly policy: Pick<EmailDomainPolicyService, 'refuses'>) {}

  async check(email: string): Promise<boolean> {
    return !(await this.policy.refuses(email, 'lead'));
  }
}
