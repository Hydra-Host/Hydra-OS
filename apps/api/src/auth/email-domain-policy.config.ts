import { normalizeDomain, parseEmailDomainList, type EmailDomainPolicyOptions } from '@repo/auth';

export const BLOCKED_EMAIL_DOMAINS_ENV = 'BLOCKED_EMAIL_DOMAINS';
export const ALLOWED_EMAIL_DOMAINS_ENV = 'ALLOWED_EMAIL_DOMAINS';
export const RESERVED_EMAIL_DOMAINS_ENV = 'RESERVED_EMAIL_DOMAINS';
export const SIGNUP_BLOCK_DISPOSABLE_EMAIL_ENV = 'SIGNUP_BLOCK_DISPOSABLE_EMAIL';

const NO_RESERVED_DOMAINS = 'none';

type Env = Readonly<Record<string, string | undefined>>;

export interface EmailDomainPolicyConfig extends Omit<EmailDomainPolicyOptions, 'reservedDomains'> {
  /** The configured list, or the operator SSO domain of the environment when the list is derived. */
  reservedDomains: string[];
  /** True when RESERVED_EMAIL_DOMAINS is unset, so the SSO domains of the operator organization are added. */
  deriveReservedDomains: boolean;
}

// A mistyped entry would silently leave a domain open, so it stops the boot and names itself.
function domainList(env: Env, name: string): string[] {
  const { domains, invalid } = parseEmailDomainList(env[name]);
  if (invalid.length > 0) {
    throw new Error(
      `${name} holds ${invalid.map((entry) => JSON.stringify(entry)).join(', ')}, which is not a domain name. ` +
        'Write a comma separated list of domains such as "example.com,example.org".',
    );
  }
  return domains;
}

function blockDisposable(env: Env): boolean {
  const raw = env[SIGNUP_BLOCK_DISPOSABLE_EMAIL_ENV]?.trim().toLowerCase() ?? '';
  if (raw === '' || raw === 'true') return true;
  if (raw === 'false') return false;
  throw new Error(`${SIGNUP_BLOCK_DISPOSABLE_EMAIL_ENV} must be "true" or "false", got ${JSON.stringify(raw)}.`);
}

function reservedDomains(env: Env): Pick<EmailDomainPolicyConfig, 'reservedDomains' | 'deriveReservedDomains'> {
  const raw = env[RESERVED_EMAIL_DOMAINS_ENV]?.trim() ?? '';
  if (raw.toLowerCase() === NO_RESERVED_DOMAINS) return { reservedDomains: [], deriveReservedDomains: false };
  if (raw !== '') {
    return { reservedDomains: domainList(env, RESERVED_EMAIL_DOMAINS_ENV), deriveReservedDomains: false };
  }
  // The operator SSO seed validates this variable itself; here a malformed value only derives nothing.
  const seeded = normalizeDomain(env.HYDRAOS_BOOTSTRAP_SSO_DOMAIN);
  return { reservedDomains: seeded ? [seeded] : [], deriveReservedDomains: true };
}

/** Unset variables give the safe default: the built in block list, no allow list, disposable providers refused. */
export function resolveEmailDomainPolicyConfig(env: Env = process.env): EmailDomainPolicyConfig {
  return {
    blockedDomains: domainList(env, BLOCKED_EMAIL_DOMAINS_ENV),
    allowedDomains: domainList(env, ALLOWED_EMAIL_DOMAINS_ENV),
    blockDisposable: blockDisposable(env),
    hashKey: env.BETTER_AUTH_SECRET?.trim() || undefined,
    ...reservedDomains(env),
  };
}
