import { isPublicRoutableHost } from '@better-auth/core/utils/host';
import { discoverOIDCConfig, type HydratedOIDCConfig } from '@better-auth/sso';

export type SsoOidcDiscovery = (issuer: string) => Promise<HydratedOIDCConfig>;

export interface CreateSsoOidcDiscoveryOptions {
  trustedOrigins?: string[];
  trustAllOrigins?: boolean;
}

/** The outbound guard of the host: the URL rule, and a scope in which each fetch of the plugin is a guarded fetch. */
export interface SsoOidcDiscoveryGuard {
  run<T>(purpose: 'discovery', action: () => Promise<T>): Promise<T>;
  allowsUrl(url: string): boolean;
}

/** Discovery of the plugin, with its origin rule and its fetch replaced by the guard. */
export const createGuardedSsoOidcDiscovery =
  (guard: SsoOidcDiscoveryGuard): SsoOidcDiscovery =>
  (issuer) =>
    guard.run('discovery', () => discoverOIDCConfig({ issuer, isTrustedOrigin: (url) => guard.allowsUrl(url) }));

/** Unguarded: it uses the plain fetch and pins no address. For test suites only, never for an issuer that a caller chose. The hub uses `createGuardedSsoOidcDiscovery`. */
export const createSsoOidcDiscovery = ({
  trustedOrigins = [],
  trustAllOrigins = false,
}: CreateSsoOidcDiscoveryOptions = {}): SsoOidcDiscovery => {
  const isTrustedOrigin = (url: string): boolean => {
    if (trustAllOrigins) return true;
    try {
      const parsed = new URL(url);
      if (trustedOrigins.includes(parsed.origin)) return true;
      return parsed.protocol === 'https:' && isPublicRoutableHost(parsed.hostname);
    } catch {
      return false;
    }
  };
  return (issuer) => discoverOIDCConfig({ issuer, isTrustedOrigin });
};
