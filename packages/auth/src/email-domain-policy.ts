import { domainMatches } from '@repo/sso';
import { APIError } from 'better-auth/api';
import { createHash, createHmac } from 'node:crypto';

import { DISPOSABLE_EMAIL_DOMAINS } from './disposable-email-domains.ts';
import { normalizeDomain, parseEmailAddress } from './email-domain.ts';

/** Refused on every deployment, whatever BLOCKED_EMAIL_DOMAINS holds. */
export const DEFAULT_BLOCKED_EMAIL_DOMAINS: readonly string[] = ['euploading.com'];

export const EMAIL_NOT_ALLOWED_CODE = 'EMAIL_NOT_ALLOWED';
// One message for every reason, so a caller cannot learn which list matched.
export const EMAIL_NOT_ALLOWED_MESSAGE = 'This email address cannot be used to register. Contact support.';

export const emailNotAllowedError = () =>
  APIError.from('BAD_REQUEST', { message: EMAIL_NOT_ALLOWED_MESSAGE, code: EMAIL_NOT_ALLOWED_CODE });

export type EmailRejectionReason = 'reserved-domain' | 'blocked-domain' | 'disposable-domain' | 'unparsable-address';

// One flat shape: the relaxed compiler settings of the backend apps cannot narrow a boolean discriminant.
export interface EmailDomainVerdict {
  allowed: boolean;
  /** `null` exactly when the address is allowed. */
  reason: EmailRejectionReason | null;
  /** `null` when the address did not parse. */
  domain: string | null;
  /** Truncated digest of the local part, so repeated attempts correlate without storing the address. */
  localPartHash: string | null;
}

export interface EmailDomainPolicy {
  evaluate: (email: unknown) => EmailDomainVerdict;
  blockedDomains: readonly string[];
  allowedDomains: readonly string[];
  reservedDomains: readonly string[];
  blockDisposable: boolean;
}

export interface EmailDomainPolicyOptions {
  /** Added to {@link DEFAULT_BLOCKED_EMAIL_DOMAINS}. */
  blockedDomains?: readonly string[];
  /** Overrides every block, for the listed domains and their subdomains. */
  allowedDomains?: readonly string[];
  /** The operator's own domains. Only the exempt paths create these addresses, and the allow list does not open them. */
  reservedDomains?: readonly string[];
  blockDisposable?: boolean;
  /** Keys the digest of the local part that a refusal reports. */
  hashKey?: string;
}

export interface ParsedDomainList {
  domains: string[];
  invalid: string[];
}

/** Reads a comma or whitespace separated list. `@domain`, `.domain` and `*.domain` mean the domain itself. */
export function parseEmailDomainList(raw: string | undefined): ParsedDomainList {
  const domains = new Set<string>();
  const invalid: string[] = [];
  for (const entry of (raw ?? '').split(/[\s,]+/)) {
    if (entry === '') continue;
    const domain = normalizeDomain(entry.replace(/^(?:@|\*\.|\.)/, ''));
    if (domain === null) invalid.push(entry);
    else domains.add(domain);
  }
  return { domains: [...domains], invalid };
}

// domainMatches compares whole labels, so `noteuploading.com` and `euploading.com.evil.example` never match `euploading.com`.
const listCovers = (list: ReadonlySet<string>, domain: string): boolean => {
  for (const entry of list) {
    if (domainMatches(domain, { domain: entry, exactDomain: false })) return true;
  }
  return false;
};

function toDomainSet(domains: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const entry of domains) {
    const domain = normalizeDomain(entry);
    if (domain !== null) set.add(domain);
  }
  return set;
}

// Keyed when the host passes a key, so a digest in a log cannot be matched against a table of common names.
const localPartHasher = (key: string | undefined) => (localPart: string) =>
  (key ? createHmac('sha256', key) : createHash('sha256')).update(localPart.toLowerCase()).digest('hex').slice(0, 12);

export function createEmailDomainPolicy(options: EmailDomainPolicyOptions = {}): EmailDomainPolicy {
  const blocked = toDomainSet([...DEFAULT_BLOCKED_EMAIL_DOMAINS, ...(options.blockedDomains ?? [])]);
  const allowed = toDomainSet(options.allowedDomains ?? []);
  const reserved = toDomainSet(options.reservedDomains ?? []);
  const blockDisposable = options.blockDisposable ?? true;
  const hashLocalPart = localPartHasher(options.hashKey);
  const disposable = blockDisposable ? toDomainSet(DISPOSABLE_EMAIL_DOMAINS) : new Set<string>();

  const evaluate = (email: unknown): EmailDomainVerdict => {
    const parsed = parseEmailAddress(email);
    if (!parsed) return { allowed: false, reason: 'unparsable-address', domain: null, localPartHash: null };
    const { domain } = parsed;
    const localPartHash = hashLocalPart(parsed.localPart);
    if (listCovers(reserved, domain)) return { allowed: false, reason: 'reserved-domain', domain, localPartHash };
    const accepted: EmailDomainVerdict = { allowed: true, reason: null, domain, localPartHash: null };
    if (listCovers(allowed, domain)) return accepted;
    const reason: EmailRejectionReason | null = listCovers(blocked, domain)
      ? 'blocked-domain'
      : listCovers(disposable, domain)
        ? 'disposable-domain'
        : null;
    if (reason === null) return accepted;
    return { allowed: false, reason, domain, localPartHash };
  };

  return {
    evaluate,
    blockedDomains: [...blocked],
    allowedDomains: [...allowed],
    reservedDomains: [...reserved],
    blockDisposable,
  };
}
