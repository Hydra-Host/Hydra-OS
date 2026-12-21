// Proves: the address parser yields one comparison form per domain and refuses anything it would have to guess at.
import { describe, expect, it } from 'vitest';

import { normalizeDomain, normalizeEmailDomain, parseEmailAddress } from '../email-domain';

describe('normalizeEmailDomain', () => {
  it.each([
    ['ada@example.com', 'example.com'],
    ['ada@Example.COM', 'example.com'],
    ['  ada@example.com\t', 'example.com'],
    ['ada@example.com.', 'example.com'],
    ['ada@mail.eu.example.com', 'mail.eu.example.com'],
    ['ada+tag@example.com', 'example.com'],
    ["o'brien@example.com", 'example.com'],
    ['"ada"@example.com', 'example.com'],
    ['"a@b"@example.com', 'example.com'],
    ['ada@bücher.example', 'xn--bcher-kva.example'],
    ['ada@BÜCHER.example', 'xn--bcher-kva.example'],
    ['ada@XN--BCHER-KVA.example', 'xn--bcher-kva.example'],
    ['ada@euploading。com', 'euploading.com'],
    ['ada@ｅｕｐｌｏａｄｉｎｇ.com', 'euploading.com'],
    ['ada@eupl­oading.com', 'euploading.com'],
  ])('reads %j as %s', (email, domain) => {
    expect(normalizeEmailDomain(email)).toBe(domain);
  });

  it.each([
    ['empty', ''],
    ['whitespace only', '   '],
    ['no at sign', 'ada.example.com'],
    ['no local part', '@example.com'],
    ['no domain', 'ada@'],
    ['two at signs', 'ada@evil.example@example.com'],
    ['two at signs around a blocked domain', 'ada@euploading.com@example.com'],
    ['single label domain', 'ada@localhost'],
    ['IPv4 literal', 'ada@[127.0.0.1]'],
    ['bare IPv4', 'ada@127.0.0.1'],
    ['IPv6 literal', 'ada@[IPv6:::1]'],
    ['numeric top level', 'ada@example.123'],
    ['space in the domain', 'ada@exa mple.com'],
    ['space in the local part', 'ada lovelace@example.com'],
    ['newline in the middle', 'ada@example.com\nbcc@evil.example'],
    ['null byte in the local part', 'ada\u0000@example.com'],
    ['null byte in the domain', 'ada@example\u0000.com'],
    ['empty label', 'ada@example..com'],
    ['two trailing dots', 'ada@example.com..'],
    ['leading hyphen label', 'ada@-example.com'],
    ['trailing hyphen label', 'ada@example-.com'],
    ['underscore label', 'ada@exam_ple.com'],
    ['leading dot local part', '.ada@example.com'],
    ['trailing dot local part', 'ada.@example.com'],
    ['consecutive dots local part', 'ada..lovelace@example.com'],
    ['unterminated quote', '"ada@example.com'],
    ['quote closed early', '"ada"@evil.example"@example.com'],
    ['non ASCII local part', 'adä@example.com'],
    ['angle brackets', 'Ada <ada@example.com>'],
    ['comment', 'ada(comment)@example.com'],
    ['port', 'ada@example.com:25'],
    ['path', 'ada@example.com/x'],
    ['local part over 64 characters', `${'a'.repeat(65)}@example.com`],
    ['label over 63 characters', `ada@${'a'.repeat(64)}.com`],
    ['address over 254 characters', `ada@${'a.'.repeat(130)}com`],
    ['megabyte string', `${'a'.repeat(1_000_000)}@example.com`],
  ])('rejects %s', (_name, email) => {
    expect(normalizeEmailDomain(email)).toBeNull();
    expect(parseEmailAddress(email)).toBeNull();
  });

  it.each([[undefined], [null], [42], [{}], [[]], [Symbol('x')], [() => 'ada@example.com']])(
    'rejects the non-string %o without throwing',
    (value) => {
      expect(normalizeEmailDomain(value)).toBeNull();
    },
  );

  it('keeps the local part as written', () => {
    expect(parseEmailAddress('Ada.Lovelace+x@Example.com')).toEqual({
      localPart: 'Ada.Lovelace+x',
      domain: 'example.com',
    });
  });
});

describe('normalizeDomain', () => {
  it.each([
    ['Example.COM', 'example.com'],
    [' example.com. ', 'example.com'],
    ['bücher.example', 'xn--bcher-kva.example'],
  ])('reads %j as %s', (input, domain) => {
    expect(normalizeDomain(input)).toBe(domain);
  });

  it.each([[''], ['com'], ['.'], ['*.example.com'], ['example.com,evil.example'], ['http://example.com'], [undefined]])(
    'rejects %j',
    (input) => {
      expect(normalizeDomain(input)).toBeNull();
    },
  );
});
