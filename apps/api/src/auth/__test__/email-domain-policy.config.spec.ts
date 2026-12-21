// Proves: the email domain variables parse once into a safe default, and a malformed value stops the boot by name.
import { createEmailDomainPolicy } from '@repo/auth';
import { resolveEmailDomainPolicyConfig } from 'src/auth/email-domain-policy.config';
import { describe, expect, it } from 'vitest';

describe('resolveEmailDomainPolicyConfig', () => {
  it('blocks the built in domain and disposable providers when nothing is set', () => {
    const config = resolveEmailDomainPolicyConfig({});
    const policy = createEmailDomainPolicy(config);

    expect(config).toEqual({
      blockedDomains: [],
      allowedDomains: [],
      blockDisposable: true,
      reservedDomains: [],
      deriveReservedDomains: true,
    });
    expect(policy.evaluate('probe@euploading.com').reason).toBe('blocked-domain');
    expect(policy.evaluate('probe@mailinator.com').reason).toBe('disposable-domain');
    expect(policy.evaluate('ada@example.com').allowed).toBe(true);
  });

  it.each([
    ['', []],
    ['   ', []],
    ['evil.example', ['evil.example']],
    [' Evil.Example , SPAM.example.,evil.example ', ['evil.example', 'spam.example']],
    ['evil.example\nspam.example', ['evil.example', 'spam.example']],
  ])('reads BLOCKED_EMAIL_DOMAINS=%j', (raw, blockedDomains) => {
    expect(resolveEmailDomainPolicyConfig({ BLOCKED_EMAIL_DOMAINS: raw }).blockedDomains).toEqual(blockedDomains);
  });

  it('reads the allow list the same way', () => {
    expect(resolveEmailDomainPolicyConfig({ ALLOWED_EMAIL_DOMAINS: 'Partner.Example, mailinator.com' })).toMatchObject({
      allowedDomains: ['partner.example', 'mailinator.com'],
    });
  });

  it.each([
    ['BLOCKED_EMAIL_DOMAINS', 'evil.example, com'],
    ['BLOCKED_EMAIL_DOMAINS', 'ada@evil.example'],
    ['ALLOWED_EMAIL_DOMAINS', '10.0.0.1'],
    ['RESERVED_EMAIL_DOMAINS', 'exa_mple.com'],
  ])('refuses to start on %s=%j and names the variable', (name, raw) => {
    expect(() => resolveEmailDomainPolicyConfig({ [name]: raw })).toThrow(new RegExp(`^${name} holds `));
  });

  it.each([
    [undefined, true],
    ['', true],
    ['true', true],
    [' TRUE ', true],
    ['false', false],
    ['False', false],
  ])('reads SIGNUP_BLOCK_DISPOSABLE_EMAIL=%j as %s', (raw, expected) => {
    expect(resolveEmailDomainPolicyConfig({ SIGNUP_BLOCK_DISPOSABLE_EMAIL: raw }).blockDisposable).toBe(expected);
  });

  it.each([['0'], ['no'], ['off']])('refuses to start on SIGNUP_BLOCK_DISPOSABLE_EMAIL=%j', (raw) => {
    expect(() => resolveEmailDomainPolicyConfig({ SIGNUP_BLOCK_DISPOSABLE_EMAIL: raw })).toThrow(
      'SIGNUP_BLOCK_DISPOSABLE_EMAIL must be "true" or "false"',
    );
  });

  describe('reserved domains', () => {
    it('derives from the operator SSO seed domain while the variable is unset', () => {
      expect(resolveEmailDomainPolicyConfig({ HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'Operator.Example' })).toMatchObject({
        reservedDomains: ['operator.example'],
        deriveReservedDomains: true,
      });
    });

    it('derives nothing from a seed domain that is not a domain', () => {
      expect(resolveEmailDomainPolicyConfig({ HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'not a domain' })).toMatchObject({
        reservedDomains: [],
        deriveReservedDomains: true,
      });
    });

    it('uses exactly the configured list and stops deriving', () => {
      expect(
        resolveEmailDomainPolicyConfig({
          RESERVED_EMAIL_DOMAINS: 'staff.example, corp.example',
          HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'operator.example',
        }),
      ).toMatchObject({ reservedDomains: ['staff.example', 'corp.example'], deriveReservedDomains: false });
    });

    it.each([['none'], [' NONE ']])('reserves nothing for the literal %j', (raw) => {
      expect(
        resolveEmailDomainPolicyConfig({ RESERVED_EMAIL_DOMAINS: raw, HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'operator.example' }),
      ).toMatchObject({ reservedDomains: [], deriveReservedDomains: false });
    });
  });
});
