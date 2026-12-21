// Proves which SSO claims an organization can hold: no domain or issuer of the operator organization or of the
// reserved lists. A domain that another organization verified is reported, not refused. Setup: a repository stub.
import { describe, expect, it, vi } from 'vitest';

import {
  normalizeSsoIssuer,
  SsoClaimRules,
  ssoDomainsOverlap,
  ssoReservedClaimsFromEnv,
  type SsoClaim,
  type SsoReservedClaims,
} from '../sso-claim-rules';

const OPERATOR_ORG = 'org-operator';
const OPERATOR_CLAIM = { organizationId: OPERATOR_ORG, domain: 'operator.example', issuer: 'https://auth.operator.example' };

function build(
  opts: {
    reserved?: Partial<SsoReservedClaims>;
    operatorClaims?: (typeof OPERATOR_CLAIM)[];
    verifiedHolder?: { organizationId: string | null } | null;
    flaggedOperator?: boolean;
  } = {},
) {
  const repository = {
    findOperatorClaims: vi.fn().mockResolvedValue(opts.operatorClaims ?? [OPERATOR_CLAIM]),
    isOperatorOrganization: vi.fn().mockResolvedValue(opts.flaggedOperator ?? false),
    findVerifiedClaimOfDomain: vi.fn().mockResolvedValue(opts.verifiedHolder ?? null),
  };
  const reserved: SsoReservedClaims = { operatorOrganizationId: null, domains: [], issuers: [], ...opts.reserved };
  return { rules: new SsoClaimRules(repository as never, reserved), repository };
}

const claim = (overrides: Partial<SsoClaim> = {}): SsoClaim => ({
  organizationId: 'org-outsider',
  domain: 'outsider.example',
  issuer: 'https://idp.outsider.example',
  ...overrides,
});

describe('SsoClaimRules', () => {
  it('allows a claim on a domain and an issuer that nobody holds', async () => {
    await expect(build().rules.refusalFor(claim())).resolves.toBeNull();
  });

  it.each([
    ['the domain of the operator organization', 'operator.example'],
    ['a subdomain of it', 'mail.operator.example'],
    ['another case of it', 'Operator.Example'],
  ])('refuses an outside organization that claims %s', async (_label, domain) => {
    await expect(build().rules.refusalFor(claim({ domain }))).resolves.toBe('reserved-domain');
  });

  it('refuses a claim on a parent of a reserved domain, which would cover it', async () => {
    const { rules } = build({ operatorClaims: [], reserved: { domains: ['corp.operator.example'] } });
    await expect(rules.refusalFor(claim({ domain: 'operator.example' }))).resolves.toBe('reserved-domain');
  });

  it('does not take a domain that only ends with the same letters for a subdomain', async () => {
    await expect(build().rules.refusalFor(claim({ domain: 'notoperator.example' }))).resolves.toBeNull();
  });

  it.each([
    'https://auth.operator.example',
    'https://auth.operator.example/',
    'https://AUTH.operator.example',
    'https://auth.operator.example:443',
    'https://auth.operator.example./',
  ])('refuses an outside organization that names the issuer of the operator organization as %s', async (issuer) => {
    await expect(build().rules.refusalFor(claim({ issuer }))).resolves.toBe('reserved-issuer');
  });

  it('allows another tenant of a shared identity provider host', async () => {
    const operatorClaims = [{ ...OPERATOR_CLAIM, issuer: 'https://login.microsoftonline.com/tenant-a/v2.0' }];
    const { rules } = build({ operatorClaims });
    await expect(
      rules.refusalFor(claim({ issuer: 'https://login.microsoftonline.com/tenant-b/v2.0' })),
    ).resolves.toBeNull();
    await expect(rules.refusalFor(claim({ issuer: 'https://login.microsoftonline.com/tenant-a/v2.0/' }))).resolves.toBe(
      'reserved-issuer',
    );
  });

  it('refuses the domains and issuers of the reserved lists', async () => {
    const { rules } = build({
      operatorClaims: [],
      reserved: { domains: ['staff.example'], issuers: ['https://sso.staff.example/realms/staff'] },
    });
    await expect(rules.refusalFor(claim({ domain: 'staff.example' }))).resolves.toBe('reserved-domain');
    await expect(rules.refusalFor(claim({ issuer: 'https://sso.staff.example/realms/staff' }))).resolves.toBe(
      'reserved-issuer',
    );
    await expect(rules.refusalFor(claim({ issuer: 'https://sso.staff.example/realms/other' }))).resolves.toBeNull();
  });

  it('lets the operator organization hold its own domain and issuer', async () => {
    const own = claim({ organizationId: OPERATOR_ORG, domain: 'operator.example', issuer: 'https://auth.operator.example' });
    await expect(build().rules.refusalFor(own)).resolves.toBeNull();
  });

  it('knows the operator organization from its id before it has a provider', async () => {
    const { rules } = build({
      operatorClaims: [],
      reserved: { operatorOrganizationId: OPERATOR_ORG, domains: ['operator.example'] },
    });
    await expect(
      rules.refusalFor(claim({ organizationId: OPERATOR_ORG, domain: 'operator.example' })),
    ).resolves.toBeNull();
    await expect(rules.refusalFor(claim({ domain: 'operator.example' }))).resolves.toBe('reserved-domain');
  });

  it('reads the claims of the configured operator id together with those of the flagged organization', async () => {
    const { rules, repository } = build({ reserved: { operatorOrganizationId: OPERATOR_ORG } });
    await expect(rules.refusalFor(claim({ domain: 'operator.example' }))).resolves.toBe('reserved-domain');
    expect(repository.findOperatorClaims).toHaveBeenCalledWith(OPERATOR_ORG);
  });

  it('knows a flagged operator organization that has no provider and no configured id', async () => {
    const { rules, repository } = build({
      operatorClaims: [],
      reserved: { domains: ['operator.example'] },
      flaggedOperator: true,
    });
    await expect(
      rules.refusalFor(claim({ organizationId: OPERATOR_ORG, domain: 'operator.example' })),
    ).resolves.toBeNull();
    expect(repository.isOperatorOrganization).toHaveBeenCalledWith(OPERATOR_ORG);
  });

  it('does not refuse a claim on a domain that another organization verified, and names the holder', async () => {
    const { rules, repository } = build({ verifiedHolder: { organizationId: 'org-owner' } });
    await expect(rules.refusalFor(claim({ domain: 'acme.example' }))).resolves.toBeNull();
    await expect(rules.verifiedHolderElsewhere(claim({ domain: 'acme.example' }))).resolves.toBe('org-owner');
    expect(repository.findVerifiedClaimOfDomain).toHaveBeenCalledWith('acme.example');
  });

  it('names no holder for a domain that the same organization verified, or that nobody verified', async () => {
    await expect(
      build({ verifiedHolder: { organizationId: 'org-outsider' } }).rules.verifiedHolderElsewhere(claim()),
    ).resolves.toBeNull();
    await expect(build().rules.verifiedHolderElsewhere(claim())).resolves.toBeNull();
  });
});

describe('ssoReservedClaimsFromEnv', () => {
  it('reads the reserved lists, the bootstrap provider and the operator organization id', () => {
    expect(
      ssoReservedClaimsFromEnv({
        HYDRAOS_OPERATOR_ORG_ID: ' org-operator ',
        SSO_RESERVED_DOMAINS: 'staff.example, corp.example',
        SSO_RESERVED_ISSUERS: 'https://sso.staff.example',
        HYDRAOS_BOOTSTRAP_SSO_DOMAIN: 'operator.example',
        HYDRAOS_BOOTSTRAP_SSO_ISSUER: 'https://auth.operator.example',
      }),
    ).toEqual({
      operatorOrganizationId: 'org-operator',
      domains: ['staff.example', 'corp.example', 'operator.example'],
      issuers: ['https://sso.staff.example', 'https://auth.operator.example'],
    });
  });

  it('reserves nothing in an empty environment', () => {
    expect(ssoReservedClaimsFromEnv({})).toEqual({ operatorOrganizationId: null, domains: [], issuers: [] });
  });
});

describe('claim comparison', () => {
  it('normalizes an issuer to its origin and path', () => {
    expect(normalizeSsoIssuer(' https://IdP.Example.com:443/realms/Main// ')).toBe('https://idp.example.com/realms/main');
    expect(normalizeSsoIssuer('https://idp.example.com./realms/main')).toBe('https://idp.example.com/realms/main');
    expect(normalizeSsoIssuer('not a url')).toBeNull();
  });

  it('matches a domain with itself, its subdomains and its parents only', () => {
    expect(ssoDomainsOverlap('a.example', 'A.Example')).toBe(true);
    expect(ssoDomainsOverlap('x.a.example', 'a.example')).toBe(true);
    expect(ssoDomainsOverlap('a.example', 'x.a.example')).toBe(true);
    expect(ssoDomainsOverlap('ba.example', 'a.example')).toBe(false);
    expect(ssoDomainsOverlap('a.example', 'b.example')).toBe(false);
  });
});
