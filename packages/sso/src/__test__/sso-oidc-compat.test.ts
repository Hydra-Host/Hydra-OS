import { DiscoveryError } from '@better-auth/sso';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OIDC_SCOPES,
  ENTRA_MULTI_TENANT_ISSUER_MESSAGE,
  isUnsubstitutedEntraMultiTenantIssuer,
  ssoDiscoveryErrorCode,
} from '../sso-oidc-compat';

describe('DEFAULT_OIDC_SCOPES', () => {
  it('excludes offline_access, which Google and Cognito both reject at the authorization redirect', () => {
    expect(DEFAULT_OIDC_SCOPES).toEqual(['openid', 'email', 'profile']);
    expect(DEFAULT_OIDC_SCOPES).not.toContain('offline_access');
  });
});

describe('isUnsubstitutedEntraMultiTenantIssuer', () => {
  it('flags the common multi-tenant endpoint', () => {
    expect(isUnsubstitutedEntraMultiTenantIssuer('https://login.microsoftonline.com/common/v2.0')).toBe(true);
  });

  it('flags the organizations multi-tenant endpoint', () => {
    expect(isUnsubstitutedEntraMultiTenantIssuer('https://login.microsoftonline.com/organizations/v2.0')).toBe(true);
  });

  it('is case-insensitive on host and path segment', () => {
    expect(isUnsubstitutedEntraMultiTenantIssuer('https://LOGIN.MICROSOFTONLINE.COM/Common/v2.0')).toBe(true);
  });

  it('does not flag a tenant-specific issuer', () => {
    expect(
      isUnsubstitutedEntraMultiTenantIssuer('https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0'),
    ).toBe(false);
  });

  it('does not flag an unrelated issuer, including one that happens to contain "common"', () => {
    expect(isUnsubstitutedEntraMultiTenantIssuer('https://idp.example.com/common/realm')).toBe(false);
    expect(isUnsubstitutedEntraMultiTenantIssuer('https://idp.example.com')).toBe(false);
  });

  it('does not throw on an unparseable issuer', () => {
    expect(isUnsubstitutedEntraMultiTenantIssuer('not-a-url')).toBe(false);
  });
});

describe('ENTRA_MULTI_TENANT_ISSUER_MESSAGE', () => {
  it('names the tenant-specific issuer shape as the fix', () => {
    expect(ENTRA_MULTI_TENANT_ISSUER_MESSAGE).toContain('login.microsoftonline.com/<tenant-id>/v2.0');
  });
});

describe('ssoDiscoveryErrorCode', () => {
  it('names the code of a discovery error and no detail of another error', () => {
    expect(ssoDiscoveryErrorCode(new DiscoveryError('discovery_timeout', 'timed out'))).toBe('discovery_timeout');
    expect(ssoDiscoveryErrorCode(new Error('connect ECONNREFUSED 10.0.0.5:443'))).toBe('unexpected');
    expect(ssoDiscoveryErrorCode('text')).toBe('unexpected');
  });
});
