import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSsoOidcDiscovery } from '../sso-discovery';

const { discoverOIDCConfig } = vi.hoisted(() => ({ discoverOIDCConfig: vi.fn() }));

vi.mock('@better-auth/sso', () => ({ discoverOIDCConfig }));

const capturePredicate = async (options?: Parameters<typeof createSsoOidcDiscovery>[0]) => {
  discoverOIDCConfig.mockResolvedValue({ issuer: 'https://idp.example.com' });
  await createSsoOidcDiscovery(options)('https://idp.example.com');
  const params = discoverOIDCConfig.mock.calls[0]?.[0];
  expect(params.issuer).toBe('https://idp.example.com');
  return params.isTrustedOrigin;
};

describe('createSsoOidcDiscovery', () => {
  beforeEach(() => {
    discoverOIDCConfig.mockReset();
  });

  it('trusts publicly routable hosts', async () => {
    const isTrustedOrigin = await capturePredicate();
    expect(isTrustedOrigin('https://acme.okta.com/.well-known/openid-configuration')).toBe(true);
    expect(isTrustedOrigin('https://oauth2.googleapis.com/token')).toBe(true);
  });

  it('rejects loopback, private, and metadata hosts', async () => {
    const isTrustedOrigin = await capturePredicate();
    expect(isTrustedOrigin('http://127.0.0.1/.well-known/openid-configuration')).toBe(false);
    expect(isTrustedOrigin('http://localhost:8081/realms/main')).toBe(false);
    expect(isTrustedOrigin('http://10.0.0.5/token')).toBe(false);
    expect(isTrustedOrigin('http://169.254.169.254/latest/meta-data')).toBe(false);
  });

  it('rejects unparseable urls', async () => {
    const isTrustedOrigin = await capturePredicate();
    expect(isTrustedOrigin('not-a-url')).toBe(false);
  });

  it('allows non-public hosts listed in trustedOrigins', async () => {
    const isTrustedOrigin = await capturePredicate({ trustedOrigins: ['http://10.10.0.5:8081'] });
    expect(isTrustedOrigin('http://10.10.0.5:8081/.well-known/openid-configuration')).toBe(true);
    expect(isTrustedOrigin('http://10.10.0.6:8081/token')).toBe(false);
  });

  it('trusts everything when trustAllOrigins is set', async () => {
    const isTrustedOrigin = await capturePredicate({ trustAllOrigins: true });
    expect(isTrustedOrigin('http://127.0.0.1/.well-known/openid-configuration')).toBe(true);
  });
});
