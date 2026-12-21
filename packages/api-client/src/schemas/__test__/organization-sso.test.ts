import { describe, expect, it } from 'vitest';

import {
  CheckSsoDomainResponseSchema,
  OrganizationSsoProviderSchema,
  UpsertOrganizationSsoProviderRequestSchema,
  VerifySsoDomainResponseSchema,
} from '../organization-sso';

const baseUpsert = {
  issuer: 'https://idp.example.com',
  domain: 'example.com',
  clientId: 'client-1',
  clientSecret: 'secret-1',
};

describe('UpsertOrganizationSsoProviderRequestSchema domain', () => {
  it.each(['example.com', 'corp.example.com', 'a.b.c.example.co.uk'])('accepts multi-label hostname %s', (domain) => {
    expect(UpsertOrganizationSsoProviderRequestSchema.safeParse({ ...baseUpsert, domain }).success).toBe(true);
  });

  it.each(['localhost', 'Example.com', 'example.com.', '-example.com', 'example-.com', 'exam ple.com'])(
    'rejects invalid hostname %s',
    (domain) => {
      expect(UpsertOrganizationSsoProviderRequestSchema.safeParse({ ...baseUpsert, domain }).success).toBe(false);
    },
  );

  it('rejects a domain longer than 253 characters', () => {
    const domain = `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example.com`;
    expect(domain.length).toBeGreaterThan(253);
    expect(UpsertOrganizationSsoProviderRequestSchema.safeParse({ ...baseUpsert, domain }).success).toBe(false);
  });
});

describe('UpsertOrganizationSsoProviderRequestSchema issuer', () => {
  it('accepts an https issuer', () => {
    expect(UpsertOrganizationSsoProviderRequestSchema.safeParse(baseUpsert).success).toBe(true);
  });

  it('accepts an http issuer at the schema level (HTTPS is enforced in OrganizationSsoService, where it can tell a changed issuer from a stored one)', () => {
    const result = UpsertOrganizationSsoProviderRequestSchema.safeParse({
      ...baseUpsert,
      issuer: 'http://idp.example.com',
    });
    expect(result.success).toBe(true);
  });

  it('accepts an issuer of 2048 characters and rejects a longer one', () => {
    const issuerOf = (length: number) => `https://idp.example.com/${'a'.repeat(length - 'https://idp.example.com/'.length)}`;
    expect(UpsertOrganizationSsoProviderRequestSchema.safeParse({ ...baseUpsert, issuer: issuerOf(2048) }).success).toBe(
      true,
    );
    expect(UpsertOrganizationSsoProviderRequestSchema.safeParse({ ...baseUpsert, issuer: issuerOf(2049) }).success).toBe(
      false,
    );
  });

  it('rejects a bare string without a scheme', () => {
    expect(
      UpsertOrganizationSsoProviderRequestSchema.safeParse({ ...baseUpsert, issuer: 'idp.example.com' }).success,
    ).toBe(false);
  });
});

describe('UpsertOrganizationSsoProviderRequestSchema clientSecret', () => {
  it('accepts an omitted clientSecret', () => {
    const { clientSecret: _clientSecret, ...withoutSecret } = baseUpsert;
    expect(UpsertOrganizationSsoProviderRequestSchema.safeParse(withoutSecret).success).toBe(true);
  });

  it('accepts an explicit clientSecret', () => {
    expect(UpsertOrganizationSsoProviderRequestSchema.safeParse(baseUpsert).success).toBe(true);
  });

  it('rejects an empty clientSecret', () => {
    expect(UpsertOrganizationSsoProviderRequestSchema.safeParse({ ...baseUpsert, clientSecret: '' }).success).toBe(
      false,
    );
  });
});

describe('UpsertOrganizationSsoProviderRequestSchema exactDomain and defaultRoleId', () => {
  it('accepts a body with neither exactDomain nor defaultRoleId', () => {
    const parsed = UpsertOrganizationSsoProviderRequestSchema.parse(baseUpsert);
    expect('exactDomain' in parsed).toBe(false);
    expect('defaultRoleId' in parsed).toBe(false);
  });

  it('accepts exactDomain true and a null defaultRoleId', () => {
    const parsed = UpsertOrganizationSsoProviderRequestSchema.parse({
      ...baseUpsert,
      exactDomain: true,
      defaultRoleId: null,
    });
    expect(parsed).toMatchObject({ exactDomain: true, defaultRoleId: null });
  });

  it('accepts a defaultRoleId', () => {
    const parsed = UpsertOrganizationSsoProviderRequestSchema.parse({ ...baseUpsert, defaultRoleId: 'role-1' });
    expect(parsed.defaultRoleId).toBe('role-1');
  });

  it('rejects an empty defaultRoleId', () => {
    expect(UpsertOrganizationSsoProviderRequestSchema.safeParse({ ...baseUpsert, defaultRoleId: '' }).success).toBe(
      false,
    );
  });

  it('accepts a body with none of the three strict fields', () => {
    const parsed = UpsertOrganizationSsoProviderRequestSchema.parse(baseUpsert);
    expect('strict' in parsed).toBe(false);
    expect('breakGlassUserId' in parsed).toBe(false);
    expect('demoteOnMissingClaim' in parsed).toBe(false);
  });

  it('accepts strict, a break-glass id and demoteOnMissingClaim', () => {
    const parsed = UpsertOrganizationSsoProviderRequestSchema.parse({
      ...baseUpsert,
      strict: true,
      breakGlassUserId: 'user-9',
      demoteOnMissingClaim: true,
    });
    expect(parsed).toMatchObject({ strict: true, breakGlassUserId: 'user-9', demoteOnMissingClaim: true });
  });

  it('accepts a null breakGlassUserId', () => {
    const parsed = UpsertOrganizationSsoProviderRequestSchema.parse({ ...baseUpsert, breakGlassUserId: null });
    expect(parsed.breakGlassUserId).toBeNull();
  });

  it('rejects an empty breakGlassUserId', () => {
    expect(
      UpsertOrganizationSsoProviderRequestSchema.safeParse({ ...baseUpsert, breakGlassUserId: '' }).success,
    ).toBe(false);
  });
});

describe('CheckSsoDomainResponseSchema', () => {
  it.each([true, false])('round-trips ssoAvailable=%s', (ssoAvailable) => {
    const parsed = CheckSsoDomainResponseSchema.parse({ ssoAvailable });
    expect(parsed).toEqual({ ssoAvailable });
  });

  it('rejects a non-boolean ssoAvailable', () => {
    expect(CheckSsoDomainResponseSchema.safeParse({ ssoAvailable: 'yes' }).success).toBe(false);
  });
});

describe('OrganizationSsoProviderSchema', () => {
  const providerResponse = {
    providerId: 'org-1',
    issuer: 'https://idp.example.com',
    domain: 'example.com',
    exactDomain: false,
    clientId: 'client-1',
    enabled: true,
    required: false,
    rolesClaimName: null,
    defaultRoleId: null,
    strict: false,
    breakGlassUserId: null,
    demoteOnMissingClaim: false,
    domainVerification: {
      status: 'verified',
      recordName: '_hydraos-sso.example.com',
      recordValue: 'hydraos-sso-verification=abc',
      verifiedAt: '2026-01-01T00:00:00.000Z',
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };

  it('coerces ISO date strings for createdAt and updatedAt', () => {
    const parsed = OrganizationSsoProviderSchema.parse(providerResponse);
    expect(parsed.createdAt).toBeInstanceOf(Date);
    expect(parsed.updatedAt).toBeInstanceOf(Date);
    expect(parsed.domainVerification.verifiedAt).toBeInstanceOf(Date);
  });

  it('requires exactDomain and defaultRoleId in the provider response', () => {
    const { exactDomain: _exactDomain, ...withoutExactDomain } = providerResponse;
    const { defaultRoleId: _defaultRoleId, ...withoutDefaultRoleId } = providerResponse;
    expect(OrganizationSsoProviderSchema.safeParse(withoutExactDomain).success).toBe(false);
    expect(OrganizationSsoProviderSchema.safeParse(withoutDefaultRoleId).success).toBe(false);
    expect(
      OrganizationSsoProviderSchema.parse({ ...providerResponse, exactDomain: true, defaultRoleId: 'role-1' }),
    ).toMatchObject({ exactDomain: true, defaultRoleId: 'role-1' });
  });

  it.each(['strict', 'breakGlassUserId', 'demoteOnMissingClaim'] as const)(
    'requires %s in the provider response',
    (field) => {
      const { [field]: _omitted, ...withoutField } = providerResponse;
      expect(OrganizationSsoProviderSchema.safeParse(withoutField).success).toBe(false);
    },
  );

  it('returns the three strict values', () => {
    expect(
      OrganizationSsoProviderSchema.parse({
        ...providerResponse,
        strict: true,
        breakGlassUserId: 'user-9',
        demoteOnMissingClaim: true,
      }),
    ).toMatchObject({ strict: true, breakGlassUserId: 'user-9', demoteOnMissingClaim: true });
  });

  it('rejects an unknown verification status', () => {
    const result = OrganizationSsoProviderSchema.shape.domainVerification.safeParse({
      status: 'trusted',
      recordName: 'n',
      recordValue: 'v',
      verifiedAt: null,
    });
    expect(result.success).toBe(false);
  });

  it('never carries a clientSecret field', () => {
    expect('clientSecret' in OrganizationSsoProviderSchema.shape).toBe(false);
  });
});

describe('VerifySsoDomainResponseSchema', () => {
  it.each(['verified', 'pending', 'failed'] as const)('accepts status %s', (status) => {
    const parsed = VerifySsoDomainResponseSchema.parse({
      status,
      recordName: '_hydraos-sso.example.com',
      recordValue: 'hydraos-sso-verification=abc',
      reason: status === 'verified' ? null : 'No TXT record found',
      verifiedAt: null,
    });
    expect(parsed.status).toBe(status);
  });

  it('rejects an unknown status', () => {
    expect(
      VerifySsoDomainResponseSchema.safeParse({
        status: 'maybe',
        recordName: 'n',
        recordValue: 'v',
        reason: null,
        verifiedAt: null,
      }).success,
    ).toBe(false);
  });
});
