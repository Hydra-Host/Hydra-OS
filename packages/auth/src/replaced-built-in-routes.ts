export const REPLACED_SSO_MANAGEMENT_PATHS: readonly string[] = [
  '/sso/register',
  '/sso/providers',
  '/sso/get-provider',
  '/sso/update-provider',
  '/sso/delete-provider',
  '/sso/request-domain-verification',
  '/sso/verify-domain',
];

// the hub serves one OIDC callback, `SSO_CALLBACK_PATH`, and keeps no SAML configuration
export const UNSERVED_SSO_PROTOCOL_PATHS: readonly string[] = [
  '/sso/callback/:providerId',
  '/sso/saml2/sp/acs/:providerId',
  '/sso/saml2/sp/metadata',
  '/sso/saml2/sp/slo/:providerId',
  '/sso/saml2/logout/:providerId',
];

interface PluginEndpoints {
  endpoints: Record<string, { path?: unknown }>;
}

// the hub replaces every HTTP route of these plugins, so the list follows the plugin and not a hand-kept copy
export function httpEndpointPaths(plugin: PluginEndpoints): string[] {
  return Object.values(plugin.endpoints)
    .map((endpoint) => endpoint.path)
    .filter((path): path is string => typeof path === 'string');
}

// the hub uses the email OTP plugin for email verification at sign-up only: every other route stays off
export const KEPT_EMAIL_OTP_PATHS: readonly string[] = ['/email-otp/send-verification-otp', '/email-otp/verify-email'];

export const emailOtpDisabledPaths = (plugin: PluginEndpoints): string[] =>
  httpEndpointPaths(plugin).filter((path) => !KEPT_EMAIL_OTP_PATHS.includes(path));
