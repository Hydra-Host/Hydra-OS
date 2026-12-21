import { operatorOrgIdFrom } from '@hydrahost/plugin-sdk';
import { Inject, Injectable } from '@nestjs/common';
import { domainMatches } from '@repo/sso';
import { splitEnvList } from 'src/common/env-list';
import { OrganizationSsoRepository } from './organization-sso.repository';

export const SSO_RESERVED_CLAIMS = 'SSO_RESERVED_CLAIMS';

/** The domains and issuers that only the operator organization can put on an SSO provider. */
export interface SsoReservedClaims {
  operatorOrganizationId: string | null;
  domains: readonly string[];
  issuers: readonly string[];
}

export type SsoClaimRefusal = 'reserved-domain' | 'reserved-issuer';

export interface SsoClaim {
  organizationId: string;
  domain: string;
  issuer: string;
}

/** The scheme, host, port and path of an issuer, so a trailing slash or the case of the host hides no match. */
export function normalizeSsoIssuer(issuer: string): string | null {
  try {
    const url = new URL(issuer.trim());
    // a fully qualified host with its trailing dot names the same identity provider
    url.hostname = url.hostname.replace(/\.$/, '');
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`.toLowerCase();
  } catch {
    return null;
  }
}

/** A claim on a parent domain covers its subdomains, so a parent and a subdomain of a reserved domain count too. */
export function ssoDomainsOverlap(left: string, right: string): boolean {
  return (
    domainMatches(left, { domain: right, exactDomain: false }) ||
    domainMatches(right, { domain: left, exactDomain: false })
  );
}

// the bootstrap variables name the operator provider before the seed writes its row
export function ssoReservedClaimsFromEnv(env: NodeJS.ProcessEnv = process.env): SsoReservedClaims {
  return {
    operatorOrganizationId: operatorOrgIdFrom(env) ?? null,
    domains: [...splitEnvList(env.SSO_RESERVED_DOMAINS), ...splitEnvList(env.HYDRAOS_BOOTSTRAP_SSO_DOMAIN)],
    issuers: [...splitEnvList(env.SSO_RESERVED_ISSUERS), ...splitEnvList(env.HYDRAOS_BOOTSTRAP_SSO_ISSUER)],
  };
}

@Injectable()
export class SsoClaimRules {
  constructor(
    private readonly repository: OrganizationSsoRepository,
    @Inject(SSO_RESERVED_CLAIMS) private readonly reserved: SsoReservedClaims,
  ) {}

  /** Null for a claim that the organization can hold. The operator organization can hold each claim. */
  async refusalFor(claim: SsoClaim): Promise<SsoClaimRefusal | null> {
    const { operatorOrganizationId } = this.reserved;
    // one definition of the operator for the exemption and for the reserved claims: the flag or the configured id
    const operatorClaims = await this.repository.findOperatorClaims(operatorOrganizationId);
    const isOperator =
      claim.organizationId === operatorOrganizationId ||
      operatorClaims.some((row) => row.organizationId === claim.organizationId) ||
      (await this.repository.isOperatorOrganization(claim.organizationId));
    if (isOperator) return null;

    const domains = [...this.reserved.domains, ...operatorClaims.map((row) => row.domain)];
    if (domains.some((domain) => ssoDomainsOverlap(claim.domain, domain))) return 'reserved-domain';

    const issuer = normalizeSsoIssuer(claim.issuer);
    const issuers = [...this.reserved.issuers, ...operatorClaims.map((row) => row.issuer)];
    const reserved = issuer !== null && issuers.some((candidate) => normalizeSsoIssuer(candidate) === issuer);
    return reserved ? 'reserved-issuer' : null;
  }

  /** The other organization that holds the verified claim on the domain, for the record of a contested claim. It refuses nothing. */
  async verifiedHolderElsewhere(claim: Pick<SsoClaim, 'organizationId' | 'domain'>): Promise<string | null> {
    const holder = await this.repository.findVerifiedClaimOfDomain(claim.domain);
    return holder?.organizationId && holder.organizationId !== claim.organizationId ? holder.organizationId : null;
  }
}
