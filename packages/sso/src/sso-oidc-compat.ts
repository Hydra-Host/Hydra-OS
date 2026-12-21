import { DiscoveryError, type DiscoveryErrorCode } from '@better-auth/sso';

// Excludes `offline_access`: nothing here reads an IdP's refresh token back, and Google/Cognito
// both reject it at the authorization redirect (`invalid_scope`) before any login screen.
export const DEFAULT_OIDC_SCOPES = ['openid', 'email', 'profile'] as const;

const MULTI_TENANT_ISSUER_SEGMENTS = new Set(['common', 'organizations']);

export const ENTRA_EMAIL_VERIFIED_CLAIM = 'xms_edov';

export function isEntraIssuer(issuer: string): boolean {
  try {
    return new URL(issuer).hostname.toLowerCase().includes('microsoftonline');
  } catch {
    return false;
  }
}

// Microsoft's common/organizations discovery documents return an unsubstituted `{tenantid}`
// issuer placeholder, which always fails better-auth's strict issuer-equality check.
export function isUnsubstitutedEntraMultiTenantIssuer(issuer: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(issuer);
  } catch {
    return false;
  }
  if (!parsed.hostname.toLowerCase().includes('microsoftonline')) return false;
  const segments = parsed.pathname.split('/').map((segment) => segment.toLowerCase());
  return segments.some((segment) => MULTI_TENANT_ISSUER_SEGMENTS.has(segment));
}

export const ENTRA_MULTI_TENANT_ISSUER_MESSAGE =
  'This issuer is a multi-tenant Microsoft Entra endpoint ("common" or "organizations"); its discovery document ' +
  'does not substitute your tenant ID, which fails issuer validation. Use your tenant-specific issuer instead, ' +
  'e.g. https://login.microsoftonline.com/<tenant-id>/v2.0.';

/** The code of a discovery failure, for a log line. It never goes to a caller: a code tells a reachable host from an unreachable one. */
export function ssoDiscoveryErrorCode(error: unknown): DiscoveryErrorCode | 'unexpected' {
  return error instanceof DiscoveryError ? error.code : 'unexpected';
}
