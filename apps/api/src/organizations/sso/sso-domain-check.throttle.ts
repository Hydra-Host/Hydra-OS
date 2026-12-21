import { resolveAuthBypassPolicy } from 'src/common/local-simulation';

export const SSO_DOMAIN_CHECK_WINDOW_SECONDS = 60;
export const SSO_DOMAIN_CHECK_MAX_REQUESTS = 20;

export function shouldSkipSsoThrottles(): boolean {
  return resolveAuthBypassPolicy().relaxRateLimit;
}
