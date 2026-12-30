import {
  getBaseURL,
  isDynamicBaseURLConfig,
  type BetterAuthAdvancedOptions,
  type BetterAuthOptions,
} from 'better-auth';
import { createCookieGetter } from 'better-auth/cookies';

const HOST_COOKIE_PREFIX = '__Host-';
const DEFAULT_COOKIE_PREFIX = 'better-auth';

export interface HostOnlyCookieInput {
  baseURL: BetterAuthOptions['baseURL'];
  basePath: string;
  cookiePrefix?: string;
  crossSubDomainCookies?: BetterAuthAdvancedOptions['crossSubDomainCookies'];
}

export type HostOnlyCookieOptions = Pick<
  BetterAuthAdvancedOptions,
  'cookiePrefix' | 'useSecureCookies' | 'defaultCookieAttributes'
>;

/** Cookie options that name the auth cookies `__Host-` wherever the library would have made them secure. */
export function hostOnlyCookieOptions({
  baseURL,
  basePath,
  cookiePrefix = DEFAULT_COOKIE_PREFIX,
  crossSubDomainCookies,
}: HostOnlyCookieInput): HostOnlyCookieOptions {
  if (crossSubDomainCookies?.enabled) {
    throw new Error('host-only auth cookies cannot be combined with crossSubDomainCookies');
  }
  const resolved = isDynamicBaseURLConfig(baseURL) ? baseURL : getBaseURL(baseURL, basePath);
  const wouldBeSecure = createCookieGetter({
    baseURL: resolved,
    advanced: { cookiePrefix },
  })('session_token').attributes.secure;
  if (!wouldBeSecure) return { cookiePrefix };
  // useSecureCookies: false drops the library's __Secure- prefix; Secure stays on through the default attributes
  return {
    useSecureCookies: false,
    cookiePrefix: `${HOST_COOKIE_PREFIX}${cookiePrefix}`,
    defaultCookieAttributes: { secure: true },
  };
}
