import { describe, expect, it } from 'vitest';

import { ADDRESS_FAMILIES } from '../common/active-devices.service';
import { pingRequestSchema, prometheusMetricsRequestSchema } from '../monitoring.schema';

describe('pingRequestSchema address_family', () => {
  it('defaults to ipmi so a caller that omits it keeps the pre-split behaviour', () => {
    const parsed = pingRequestSchema.parse({ device_id: '42' });
    expect(parsed.address_family).toBe('ipmi');
  });

  it('accepts every family the resolver can resolve', () => {
    for (const family of ADDRESS_FAMILIES) {
      expect(pingRequestSchema.parse({ device_id: '42', address_family: family }).address_family).toBe(family);
    }
  });

  it('rejects a family the resolver has no branch for', () => {
    expect(pingRequestSchema.safeParse({ device_id: '42', address_family: 'mgmt' }).success).toBe(false);
  });

  it('offers exactly the families active-devices can extract', () => {
    const options = pingRequestSchema.innerType().innerType().shape.address_family.removeDefault().options;
    expect([...options].sort()).toEqual([...ADDRESS_FAMILIES].sort());
  });
});

describe('prometheusMetricsRequestSchema remote_write_url SSRF guard', () => {
  const BLOCKED = 'remote_write_url must not target loopback, private, link-local, or reserved IP addresses';

  function remoteWriteIssues(url: string): string[] {
    const result = prometheusMetricsRequestSchema.safeParse({ target_ip: '10.0.0.1', remote_write_url: url });
    if (result.success) return [];
    return result.error.issues.filter((issue) => issue.path[0] === 'remote_write_url').map((issue) => issue.message);
  }

  it.each([
    'http://127.0.0.1/api/v1/receive',
    'http://10.0.0.1/w',
    'http://192.168.1.1/w',
    'http://169.254.169.254/w',
    'http://[127.0.0.1]/w',
    'http://[::1]/w',
    'http://[::1%25lo]/w',
    'http://[fe80::1%25eth0]/w',
    'http://[FE80::1]/w',
    'http://[fd00::1%25x]/w',
    'http://[::ffff:127.0.0.1]/w',
    'http://[::ffff:169.254.169.254]/w',
    'http://[::ffff:7f00:1]/w',
    'http://[::127.0.0.1]/w',
    'http://100.64.0.1/w',
    'http://100.127.255.254/w',
    'http://[::ffff:100.64.0.1]/w',
  ])('rejects %s as an internal address', (url) => {
    expect(remoteWriteIssues(url)).toEqual([BLOCKED]);
  });

  it.each([
    'https://thanos.example.com/api/v1/receive',
    'http://8.8.8.8/w',
    'http://192.0.0.9/w',
    'http://[2001:4860::1]/w',
    'http://[2606:4700::1%25eth0]/w',
    'http://[2001:1::1]/w',
    'http://[::ffff:8.8.8.8]/w',
    'http://[::ffff:192.0.0.9]/w',
    'http://100.128.0.1/w',
    'http://100.63.255.255/w',
  ])('accepts %s', (url) => {
    expect(remoteWriteIssues(url)).toEqual([]);
  });

  it('keeps the localhost and path checks', () => {
    expect(remoteWriteIssues('http://localhost/w')).toEqual([
      'remote_write_url must not target localhost or cloud metadata endpoints',
    ]);
    expect(remoteWriteIssues('http://8.8.8.8')).toEqual([
      'remote_write_url must include a path (e.g. /api/v1/receive)',
    ]);
  });
});
