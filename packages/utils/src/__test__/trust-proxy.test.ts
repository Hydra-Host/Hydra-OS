import proxyaddr from 'proxy-addr';
import { describe, expect, it, vi } from 'vitest';

import { resolveTrustProxyConfig, throttleClientIp, trustProxyBootWarning } from '../trust-proxy';

describe('resolveTrustProxyConfig', () => {
  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['whitespace', '   '],
    ['false', 'false'],
    ['0', '0'],
    ['00', '00'],
  ])('does not trust proxies when %s', (_label, value) => {
    expect(resolveTrustProxyConfig(value === undefined ? {} : { TRUST_PROXY: value })).toEqual({ setting: false });
  });

  it.each([
    ['1', 1],
    ['2', 2],
    [' 3 ', 3],
    ['10', 10],
  ])('treats numeric string %j as a hop count, never as boolean true', (value, hops) => {
    const { setting } = resolveTrustProxyConfig({ TRUST_PROXY: value });
    expect(setting).toBe(hops);
    expect(setting).not.toBe(true);
  });

  it("maps only the literal 'true' to trust-every-hop", () => {
    expect(resolveTrustProxyConfig({ TRUST_PROXY: 'true' })).toEqual({ setting: true });
  });

  it.each([
    'loopback',
    '10.0.0.0/8',
    '192.168.1.10',
    '10.0.0.0/255.0.0.0',
    '::1',
    'fd00::/8',
    'loopback, 192.168.0.0/16',
  ])('passes through address/preset list %j', (value) => {
    expect(resolveTrustProxyConfig({ TRUST_PROXY: value })).toEqual({ setting: value });
  });

  it.each([
    'abc',
    'TRUE',
    'yes',
    '1.5',
    '-1',
    '+2',
    '1e1',
    '0x2',
    '99999999999999999999',
    '10.0.0.0/33',
    '300.0.0.1',
    'loopback,bogus',
    '127.0.0.1,,10.0.0.0',
    '1,2',
  ])('rejects malformed value %j', (value) => {
    expect(() => resolveTrustProxyConfig({ TRUST_PROXY: value })).toThrow(/Invalid TRUST_PROXY/);
  });
});

describe('trustProxyBootWarning', () => {
  it.each([undefined, 'false', '0'])('warns in production when TRUST_PROXY is %j', (value) => {
    const env = value === undefined ? { NODE_ENV: 'production' } : { NODE_ENV: 'production', TRUST_PROXY: value };
    expect(trustProxyBootWarning(env)).toMatch(/TRUST_PROXY is unset in production/);
  });

  it.each(['1', '2', 'loopback', '10.0.0.0/8'])('is silent in production for %j', (value) => {
    expect(trustProxyBootWarning({ NODE_ENV: 'production', TRUST_PROXY: value })).toBeNull();
  });

  it("warns in production when TRUST_PROXY is 'true'", () => {
    expect(trustProxyBootWarning({ NODE_ENV: 'production', TRUST_PROXY: 'true' })).toMatch(/client-forgeable/);
  });

  it('is silent outside production', () => {
    expect(trustProxyBootWarning({ NODE_ENV: 'development' })).toBeNull();
    expect(trustProxyBootWarning({ TRUST_PROXY: 'true' })).toBeNull();
  });
});

describe('throttleClientIp', () => {
  const env = { TRUST_PROXY: 'loopback,uniquelocal,198.51.100.0/24' };
  const req = (remoteAddress: string, xff: string) => ({
    socket: { remoteAddress },
    headers: { 'x-forwarded-for': xff },
  });

  it('takes the client from a public chain through the node proxy', () => {
    expect(throttleClientIp(req('10.0.0.5', '203.0.113.7, 198.51.100.4'), env)).toBe('203.0.113.7');
  });

  it('keys a private caller behind a trusted proxy on its own address, not its forged entry', () => {
    expect(throttleClientIp(req('10.0.0.5', '192.0.2.1, 10.20.0.9'), env)).toBe('10.20.0.9');
  });

  it('keeps the documented residual: a direct private peer is trusted like the node proxy', () => {
    expect(throttleClientIp(req('10.20.0.9', '192.0.2.1'), env)).toBe('192.0.2.1');
  });

  it('collapses the key onto a second private proxy (documented known limit)', () => {
    expect(throttleClientIp(req('10.0.0.5', '203.0.113.7, 10.30.0.2'), env)).toBe('10.30.0.2');
  });

  it('trusts a second private proxy past hop 0 only when TRUST_PROXY lists its CIDR explicitly', () => {
    const listed = { TRUST_PROXY: 'loopback,uniquelocal,10.30.0.0/24' };
    expect(throttleClientIp(req('10.0.0.5', '203.0.113.7, 10.30.0.2'), listed)).toBe('203.0.113.7');
  });

  it('applies the same rules to IPv4-mapped addresses', () => {
    expect(throttleClientIp(req('::ffff:10.0.0.5', '192.0.2.1, ::ffff:10.20.0.9'), env)).toBe('::ffff:10.20.0.9');
  });

  it('returns undefined without a socket', () => {
    expect(throttleClientIp({ headers: { 'x-forwarded-for': '192.0.2.1' } }, env)).toBeUndefined();
  });

  it('returns request.ip unchanged for a hop-count setting', () => {
    const request = { ...req('10.0.0.5', '203.0.113.7, 198.51.100.4'), ip: '198.51.100.4' };
    expect(throttleClientIp(request, { TRUST_PROXY: '1' })).toBe('198.51.100.4');
    expect(proxyaddr(request, (_a: string, i: number) => i < 1)).toBe('198.51.100.4');
  });

  it('compiles the trust functions once per TRUST_PROXY string', () => {
    const memoEnv = { TRUST_PROXY: 'loopback,uniquelocal,198.51.100.0/25' };
    const compile = vi.spyOn(proxyaddr, 'compile');
    throttleClientIp(req('10.0.0.5', '203.0.113.7'), memoEnv);
    const afterFirst = compile.mock.calls.length;
    expect(afterFirst).toBeGreaterThan(0);
    throttleClientIp(req('10.0.0.5', '203.0.113.8'), memoEnv);
    expect(compile.mock.calls.length).toBe(afterFirst);
    compile.mockRestore();
  });
});
