// Proves: the policy blocks a listed domain with its subdomains and nothing that only looks like it, and the allow list wins.
import { describe, expect, it } from 'vitest';

import { DISPOSABLE_EMAIL_DOMAINS } from '../disposable-email-domains';
import { normalizeDomain } from '../email-domain';
import {
  createEmailDomainPolicy,
  DEFAULT_BLOCKED_EMAIL_DOMAINS,
  EMAIL_NOT_ALLOWED_CODE,
  emailNotAllowedError,
  parseEmailDomainList,
} from '../email-domain-policy';

const reasonFor = (policy: ReturnType<typeof createEmailDomainPolicy>, email: unknown) => {
  const verdict = policy.evaluate(email);
  expect(verdict.allowed).toBe(verdict.reason === null);
  return verdict.reason ?? 'allowed';
};

describe('createEmailDomainPolicy', () => {
  const policy = createEmailDomainPolicy({ blockedDomains: ['blocked.example', 'xn--bcher-kva.example'] });

  it.each([
    ['probe@euploading.com', 'blocked-domain'],
    ['probe@EUPLOADING.COM', 'blocked-domain'],
    ['probe@euploading.com.', 'blocked-domain'],
    ['probe@a.euploading.com', 'blocked-domain'],
    ['probe@a.b.euploading.com', 'blocked-domain'],
    ['probe@ｅuploading.com', 'blocked-domain'],
    ['probe@blocked.example', 'blocked-domain'],
    ['probe@bücher.example', 'blocked-domain'],
    ['probe@mail.xn--bcher-kva.example', 'blocked-domain'],
    ['probe@mailinator.com', 'disposable-domain'],
    ['probe@inbox.mailinator.com', 'disposable-domain'],
    ['probe@noteuploading.com', 'allowed'],
    ['probe@euploading.com.evil.example', 'allowed'],
    ['probe@euploading.co', 'allowed'],
    ['probe@euploading.com.au', 'allowed'],
    ['probe@xeuploading.com', 'allowed'],
    ['probe@uploading.com', 'allowed'],
    ['ada@example.com', 'allowed'],
    ['euploading.com@example.com', 'allowed'],
    ['probe@euploading.com@example.com', 'unparsable-address'],
    ['probe@[10.0.0.1]', 'unparsable-address'],
    ['probe@10.0.0.1', 'unparsable-address'],
    ['not an address', 'unparsable-address'],
    [undefined, 'unparsable-address'],
  ])('judges %j as %s', (email, expected) => {
    expect(reasonFor(policy, email)).toBe(expected);
  });

  it('blocks only the built in domain when no list is configured', () => {
    const bare = createEmailDomainPolicy({ blockDisposable: false });

    expect(bare.blockedDomains).toEqual([...DEFAULT_BLOCKED_EMAIL_DOMAINS]);
    expect(reasonFor(bare, 'probe@euploading.com')).toBe('blocked-domain');
    expect(reasonFor(bare, 'probe@mailinator.com')).toBe('allowed');
    expect(reasonFor(bare, 'ada@example.com')).toBe('allowed');
  });

  it('lets the allow list override a blocked domain and a disposable one, subdomains included', () => {
    const withAllow = createEmailDomainPolicy({
      blockedDomains: ['partner.example'],
      allowedDomains: ['partner.example', 'mailinator.com', 'ok.euploading.com'],
    });

    expect(reasonFor(withAllow, 'ada@partner.example')).toBe('allowed');
    expect(reasonFor(withAllow, 'ada@eu.partner.example')).toBe('allowed');
    expect(reasonFor(withAllow, 'ada@mailinator.com')).toBe('allowed');
    expect(reasonFor(withAllow, 'ada@ok.euploading.com')).toBe('allowed');
    expect(reasonFor(withAllow, 'ada@euploading.com')).toBe('blocked-domain');
    expect(reasonFor(withAllow, 'ada@other.euploading.com')).toBe('blocked-domain');
  });

  it('reserves a domain and its subdomains ahead of every other list', () => {
    const withReserved = createEmailDomainPolicy({
      reservedDomains: ['Operator.Example'],
      allowedDomains: ['operator.example'],
      blockedDomains: ['operator.example'],
    });

    expect(withReserved.reservedDomains).toEqual(['operator.example']);
    expect(reasonFor(withReserved, 'staff@operator.example')).toBe('reserved-domain');
    expect(reasonFor(withReserved, 'staff@eu.operator.example')).toBe('reserved-domain');
    expect(reasonFor(withReserved, 'staff@notoperator.example')).toBe('allowed');
    expect(reasonFor(withReserved, 'staff@operator.example.evil.example')).toBe('allowed');
    expect(reasonFor(withReserved, 'staff@operator.example@evil.example')).toBe('unparsable-address');
  });

  it('reports the domain and a digest of the local part, never the address', () => {
    const first = policy.evaluate('Probe.One@a.euploading.com');
    const sameLocalPart = policy.evaluate('probe.one@euploading.com');
    const otherLocalPart = policy.evaluate('probe.two@euploading.com');

    expect(first).toEqual({
      allowed: false,
      reason: 'blocked-domain',
      domain: 'a.euploading.com',
      localPartHash: expect.stringMatching(/^[0-9a-f]{12}$/),
    });
    expect(JSON.stringify(first)).not.toContain('robe');
    expect(sameLocalPart.localPartHash).toBe(first.localPartHash);
    expect(otherLocalPart.localPartHash).not.toBe(first.localPartHash);
  });

  it('keys the digest when the host passes a key', () => {
    const digest = (hashKey?: string) =>
      createEmailDomainPolicy({ hashKey }).evaluate('probe@euploading.com').localPartHash;

    expect(digest('key-one')).toBe('e71219be65bb');
    expect(digest('key-one')).toBe(digest('key-one'));
    expect(digest('key-one')).not.toBe(digest('key-two'));
    expect(digest('key-one')).not.toBe(digest());
  });

  it('answers every refusal with one status, code and message', () => {
    const error = emailNotAllowedError();

    expect(EMAIL_NOT_ALLOWED_CODE).toBe('EMAIL_NOT_ALLOWED');
    expect(error.statusCode).toBe(400);
    expect(error.body).toEqual({
      code: EMAIL_NOT_ALLOWED_CODE,
      message: 'This email address cannot be used to register. Contact support.',
    });
  });
});

describe('the built in disposable list', () => {
  it('holds canonical, unique, sorted domains and includes mailinator.com', () => {
    expect(DISPOSABLE_EMAIL_DOMAINS).toContain('mailinator.com');
    expect(DISPOSABLE_EMAIL_DOMAINS.map((domain) => normalizeDomain(domain))).toEqual([...DISPOSABLE_EMAIL_DOMAINS]);
    expect([...new Set(DISPOSABLE_EMAIL_DOMAINS)].sort()).toEqual([...DISPOSABLE_EMAIL_DOMAINS]);
  });
});

describe('parseEmailDomainList', () => {
  it.each([
    [undefined, []],
    ['', []],
    [' , ,, ', []],
    ['euploading.com', ['euploading.com']],
    [' Evil.Example ,\n\tSPAM.example. ', ['evil.example', 'spam.example']],
    ['evil.example,EVIL.EXAMPLE,evil.example.', ['evil.example']],
    ['@evil.example, *.spam.example, .junk.example', ['evil.example', 'spam.example', 'junk.example']],
    ['bücher.example', ['xn--bcher-kva.example']],
  ])('reads %j', (raw, domains) => {
    expect(parseEmailDomainList(raw)).toEqual({ domains, invalid: [] });
  });

  it('names each entry that is not a domain and keeps the valid ones', () => {
    expect(parseEmailDomainList('evil.example, com, 10.0.0.1, ada@evil.example, exa_mple.com')).toEqual({
      domains: ['evil.example'],
      invalid: ['com', '10.0.0.1', 'ada@evil.example', 'exa_mple.com'],
    });
  });
});
