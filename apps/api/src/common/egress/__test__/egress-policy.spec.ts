// Proves the URL and address rules of the guarded fetch against the issuer forms of an observed abuse.
// No network: the rules are pure.
import { describe, expect, it } from 'vitest';
import {
  checkEgressUrl,
  createEgressAddressFilter,
  egressDenyListWarning,
  redactEgressUrl,
  resolveEgressPolicy,
  type EgressPolicy,
} from '../egress-policy';

const PORTS = 'SSO_EGRESS_ALLOWED_PORTS';

const policy = (overrides: Partial<EgressPolicy> = {}): EgressPolicy => ({
  ...resolveEgressPolicy({}, { trustedOrigins: [], allowAll: false, allowedPortsVariable: PORTS }),
  ...overrides,
});

const reasonOf = (url: string, overrides?: Partial<EgressPolicy>): string => {
  const check = checkEgressUrl(policy(overrides), url);
  return 'reason' in check ? check.reason : 'allowed';
};

describe('checkEgressUrl', () => {
  it.each([
    'https://accounts.google.com',
    'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0',
    'https://idp.example.com:443/realms/main',
    'https://IDP.Example.COM/realms/main',
    'https://idp.example.com./realms/main',
    'https://xn--bcher-kva.example/',
    'https://bücher.example/',
  ])('allows %s', (url) => {
    expect(reasonOf(url)).toBe('allowed');
  });

  it.each([
    ['http://127.0.0.1', 'scheme'],
    ['http://idp.example.com', 'scheme'],
    ['ftp://idp.example.com', 'scheme'],
    ['file:///etc/passwd', 'scheme'],
    ['https://localhost:443', 'hostname'],
    ['https://127.0.0.1:8443', 'ip-literal'],
    ['https://127.0.0.1:9000', 'ip-literal'],
    ['https://169.254.169.254/latest/meta-data/', 'ip-literal'],
    ['https://10.0.10.7', 'ip-literal'],
    ['https://172.16.0.9', 'ip-literal'],
    ['https://8.8.4.5', 'ip-literal'],
    ['https://8.8.4.5:22', 'ip-literal'],
    ['https://8.8.4.5:443', 'ip-literal'],
    ['https://8.8.4.5:445', 'ip-literal'],
    ['https://8.8.4.5:5000', 'ip-literal'],
    ['https://8.8.4.5:9999', 'ip-literal'],
    ['https://8.8.4.5:12345', 'ip-literal'],
    ['https://8.8.4.5:12346', 'ip-literal'],
    ['https://1.1.1.104', 'ip-literal'],
    ['https://2130706433/', 'ip-literal'],
    ['https://0x7f000001/', 'ip-literal'],
    ['https://0x7f.1/', 'ip-literal'],
    ['https://0177.0.0.1/', 'ip-literal'],
    ['https://127.1/', 'ip-literal'],
    ['https://127.0.0.1./', 'ip-literal'],
    ['https://[::1]/', 'ip-literal'],
    ['https://[::ffff:127.0.0.1]/', 'ip-literal'],
    ['https://[::ffff:a9fe:a9fe]/', 'ip-literal'],
    ['https://[fe80::1]/', 'ip-literal'],
    ['https://[2606:4700::1111]/', 'ip-literal'],
    ['https://good.example@127.0.0.1/', 'credentials-in-url'],
    ['https://user:pass@idp.example.com/', 'credentials-in-url'],
    ['https://idp.example.com:8443', 'port'],
    ['https://idp.example.com:22', 'port'],
    ['https://idp.example.com:80', 'port'],
    ['https://intranet/', 'hostname'],
    ['not a url', 'invalid-url'],
    ['', 'invalid-url'],
  ])('refuses %s (%s)', (url, reason) => {
    expect(reasonOf(url)).toBe(reason);
  });

  it('allows the redirect service of the abuse as a URL, since the redirect is refused at fetch time', () => {
    expect(reasonOf('https://httpbin.org/redirect-to?url=http://169.254.169.254/latest/meta-data/')).toBe('allowed');
  });

  it('allows another port only when the operator lists it', () => {
    const env = { SSO_EGRESS_ALLOWED_PORTS: '443, 8443' };
    const listed = resolveEgressPolicy(env, { trustedOrigins: [], allowAll: false, allowedPortsVariable: PORTS });
    expect('reason' in checkEgressUrl(listed, 'https://idp.example.com:8443')).toBe(false);
    expect('reason' in checkEgressUrl(listed, 'https://idp.example.com:9000')).toBe(true);
  });

  it('refuses a port list that does not parse', () => {
    expect(() =>
      resolveEgressPolicy({ SSO_EGRESS_ALLOWED_PORTS: '443,https' }, { trustedOrigins: [], allowAll: false, allowedPortsVariable: PORTS }),
    ).toThrow('SSO_EGRESS_ALLOWED_PORTS');
  });

  it('exempts an origin that the operator trusts, and no other port of its host', () => {
    const trusted = { trustedOrigins: new Set(['http://10.10.0.5:8081']) };
    expect(checkEgressUrl(policy(trusted), 'http://10.10.0.5:8081/realms/main')).toMatchObject({ exempt: true });
    expect(reasonOf('http://10.10.0.5:8082/realms/main', trusted)).toBe('scheme');
    expect(reasonOf('https://10.10.0.5:8081/realms/main', trusted)).toBe('ip-literal');
    expect(reasonOf('http://user:pass@10.10.0.5:8081/', trusted)).toBe('credentials-in-url');
  });

  it('keeps plain http off unless the bypass is on', () => {
    expect(resolveEgressPolicy({}, { trustedOrigins: [], allowAll: false, allowedPortsVariable: PORTS }).allowHttp).toBe(false);
    const bypass = resolveEgressPolicy({}, { trustedOrigins: [], allowAll: true, allowedPortsVariable: PORTS });
    expect(checkEgressUrl(bypass, 'http://127.0.0.1:5556/dex')).toMatchObject({ exempt: true });
  });

  it('holds plain http to the port list when only http is allowed', () => {
    expect(reasonOf('http://idp.example.com/', { allowHttp: true })).toBe('port');
    expect(reasonOf('http://idp.example.com:443/', { allowHttp: true })).toBe('allowed');
  });
});

describe('createEgressAddressFilter', () => {
  const isDenied = createEgressAddressFilter();

  it.each([
    '0.0.0.0',
    '127.0.0.1',
    '127.255.255.254',
    '10.0.10.7',
    '172.16.0.9',
    '172.31.255.255',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.1',
    '100.110.71.38',
    '100.100.100.200',
    '192.0.0.8',
    '192.0.2.1',
    '198.18.0.1',
    '198.51.100.7',
    '203.0.113.7',
    '224.0.0.1',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '::ffff:a9fe:a9fe',
    '::ffff:100.64.0.1',
    'fe80::1',
    'fc00::1',
    'fd00:ec2::254',
    'fec0::1',
    'ff02::1',
    '64:ff9b::a00:1',
    '100::1',
    '2001:db8::1',
    '2001::1',
    '2002:a00:1::1',
    '3fff::1',
    'not-an-address',
    '',
  ])('denies %s', (address) => {
    expect(isDenied(address)).toBe(true);
  });

  it.each(['8.8.8.8', '8.8.4.5', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '::ffff:808:808'])(
    'allows the public address %s',
    (address) => {
      expect(isDenied(address)).toBe(false);
    },
  );

  it('denies the ranges that the operator adds, in both families and behind an IPv4 mapping', () => {
    const withInfra = createEgressAddressFilter(['8.8.4.0/24', '1.1.1.104', '2606:4700::/32']);
    expect(withInfra('8.8.4.5')).toBe(true);
    expect(withInfra('::ffff:8.8.4.5')).toBe(true);
    expect(withInfra('1.1.1.104')).toBe(true);
    expect(withInfra('1.1.1.105')).toBe(false);
    expect(withInfra('2606:4700::1111')).toBe(true);
    expect(withInfra('8.8.8.8')).toBe(false);
  });

  it('reads the added ranges from EGRESS_DENY_CIDRS and refuses a list that does not parse', () => {
    const resolved = resolveEgressPolicy(
      { EGRESS_DENY_CIDRS: '8.8.4.0/24, 1.1.1.104/32' },
      { trustedOrigins: [], allowAll: false, allowedPortsVariable: PORTS },
    );
    expect(resolved.isDeniedAddress('8.8.4.5')).toBe(true);
    expect(resolved.isDeniedAddress('8.8.8.8')).toBe(false);
    for (const bad of ['8.8.4.0/33', 'example.com/24', '10.0.0.0/8/8', '10.0.0.0/x']) {
      expect(() => createEgressAddressFilter([bad])).toThrow('EGRESS_DENY_CIDRS');
    }
  });
});

describe('egressDenyListWarning', () => {
  it('warns a production hub that has no deny list, and nobody else', () => {
    expect(egressDenyListWarning({ NODE_ENV: 'production' })).toContain('EGRESS_DENY_CIDRS is empty');
    expect(egressDenyListWarning({ NODE_ENV: 'production', EGRESS_DENY_CIDRS: ' , ' })).toContain('is empty');
    expect(egressDenyListWarning({ NODE_ENV: 'production', EGRESS_DENY_CIDRS: '198.51.100.0/24' })).toBeNull();
    expect(egressDenyListWarning({ NODE_ENV: 'development' })).toBeNull();
    expect(egressDenyListWarning({})).toBeNull();
  });
});

describe('redactEgressUrl', () => {
  it('keeps the scheme, the host and the port only', () => {
    expect(redactEgressUrl('https://user:secret@idp.example.com:8443/realms/a?token=b#c')).toBe(
      'https://idp.example.com:8443',
    );
    expect(redactEgressUrl('nonsense')).toBe('(unparseable URL)');
  });
});
