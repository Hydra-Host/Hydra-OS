import { describe, expect, it } from 'vitest';

import { loadRedisConfig, redisTlsOptions } from '../redis.config';
import { RedisTransportPolicyError } from '../redis.errors';

describe('loadRedisConfig — REDIS_SCAN_COUNT', () => {
  it('defaults to 1000 so a full-keyspace SCAN on a high-latency Redis stays within the hub job wait', () => {
    expect(loadRedisConfig({}).scanCount).toBe(1000);
  });

  it('reads REDIS_SCAN_COUNT so operators can raise the page size without a rebuild', () => {
    expect(loadRedisConfig({ REDIS_SCAN_COUNT: '10000' }).scanCount).toBe(10_000);
  });

  it('rejects a non-integer REDIS_SCAN_COUNT instead of silently scanning with a bad page size', () => {
    expect(() => loadRedisConfig({ REDIS_SCAN_COUNT: 'lots' })).toThrow('REDIS_SCAN_COUNT must be an integer');
  });
});

describe('loadRedisConfig — transport policy', () => {
  it.each(['redis://localhost:6379/0', 'redis://127.0.0.1:6379', 'redis://127.200.0.1:6379', 'redis://[::1]:6379'])(
    'accepts plaintext %s because loopback traffic never leaves the host',
    (url) => {
      expect(loadRedisConfig({ REDIS_URL: url }).tls).toBe(false);
    },
  );

  it('refuses plaintext redis:// to a non-loopback host', () => {
    expect(() => loadRedisConfig({ REDIS_URL: 'redis://redis.example.test:6379' })).toThrow(RedisTransportPolicyError);
  });

  it('names the host but never the password when it refuses', () => {
    const load = (): unknown => loadRedisConfig({ REDIS_URL: 'redis://zone-acl:s3cret-pw@redis.example.test:6379' });
    expect(load).toThrow(/redis\.example\.test/);
    expect(load).not.toThrow(/s3cret-pw/);
  });

  it('accepts plaintext to a non-loopback host when REDIS_ALLOW_PLAINTEXT=true', () => {
    expect(loadRedisConfig({ REDIS_URL: 'redis://10.0.0.5:6379', REDIS_ALLOW_PLAINTEXT: 'true' }).tls).toBe(false);
  });

  it.each([
    { REDIS_URL: 'redis://localhost:6379/0' },
    { REDIS_URL: 'redis://10.0.0.5:6379', REDIS_ALLOW_PLAINTEXT: 'true' },
  ])('refuses REDIS_CA_CERT next to plaintext $REDIS_URL', (env) => {
    expect(() => loadRedisConfig({ ...env, REDIS_CA_CERT: '/etc/redis/ca.pem' })).toThrow(RedisTransportPolicyError);
  });

  it.each(['', '/etc/redis/ca.pem'])('accepts rediss:// to a remote host with REDIS_CA_CERT=%j', (caCert) => {
    const config = loadRedisConfig({ REDIS_URL: 'rediss://redis.example.test:6380', REDIS_CA_CERT: caCert });
    expect(config.tls).toBe(true);
    expect(config.tlsCaCert).toBe(caCert);
  });
});

describe('redisTlsOptions', () => {
  it('sets the server name to the host so an SNI-routed proxy serves the certificate of that host', () => {
    expect(redisTlsOptions({ host: 'redis.example.test', tlsCaCert: '' })).toEqual({
      servername: 'redis.example.test',
    });
  });

  it.each(['10.0.0.5', '::1'])('sets no server name for the IP address %s', (host) => {
    expect(redisTlsOptions({ host, tlsCaCert: '' })).toEqual({});
  });
});
