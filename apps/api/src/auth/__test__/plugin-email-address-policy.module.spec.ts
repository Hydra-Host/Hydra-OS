// Proves the plugin policy token resolves to the hub email domain policy and carries the hub refusal wording.
import 'reflect-metadata';

import { EMAIL_ADDRESS_NOT_ALLOWED_MESSAGE, PLUGIN_EMAIL_ADDRESS_POLICY } from '@hydrahost/plugin-sdk';
import { EMAIL_NOT_ALLOWED_MESSAGE } from '@repo/auth';
import { describe, expect, it } from 'vitest';

import { EmailDomainPolicyModule } from '../email-domain-policy.module';
import { PluginEmailAddressPolicyAdapter } from '../plugin-email-address-policy.adapter';
import { PluginEmailAddressPolicyModule } from '../plugin-email-address-policy.module';

describe('PluginEmailAddressPolicyModule', () => {
  it('exports the token globally and binds the adapter over the hub email domain policy', () => {
    expect(Reflect.getMetadata('__module:global__', PluginEmailAddressPolicyModule)).toBe(true);
    expect(Reflect.getMetadata('exports', PluginEmailAddressPolicyModule)).toEqual([PLUGIN_EMAIL_ADDRESS_POLICY]);
    expect(Reflect.getMetadata('imports', PluginEmailAddressPolicyModule)).toEqual([EmailDomainPolicyModule]);
    expect(Reflect.getMetadata('providers', PluginEmailAddressPolicyModule)).toEqual([
      { provide: PLUGIN_EMAIL_ADDRESS_POLICY, useClass: PluginEmailAddressPolicyAdapter },
    ]);
  });

  it('uses the same refusal wording as the hub', () => {
    expect(EMAIL_ADDRESS_NOT_ALLOWED_MESSAGE).toBe(EMAIL_NOT_ALLOWED_MESSAGE);
  });
});
