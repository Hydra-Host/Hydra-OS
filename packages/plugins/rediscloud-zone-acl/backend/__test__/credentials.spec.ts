import { Buffer } from 'node:buffer';

import { describe, expect, it } from 'vitest';

import { generateEncryptionKey, spokeRedisUrl, zoneAclRuleCommands } from '../credentials';

describe('generateEncryptionKey', () => {
  it('emits base64 that decodes to exactly 32 bytes for the spoke at-rest-key contract', () => {
    const key = generateEncryptionKey();
    expect(key).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);
    expect(Buffer.from(key, 'base64').length).toBe(32);
  });

  it('produces a fresh key on each call', () => {
    expect(generateEncryptionKey()).not.toBe(generateEncryptionKey());
  });
});

describe('zoneAclRuleCommands', () => {
  it('emits the redisRule body Redis Cloud accepts: categories first, then resetchannels before the zone patterns', () => {
    expect(zoneAclRuleCommands('zone-123')).toBe(
      '+@all -@admin -@dangerous +info resetchannels ~zone-123:* &zone-123:*',
    );
  });
});

describe('spokeRedisUrl', () => {
  const target = { databaseId: 2, publicEndpoint: 'db.example.com:6380' };

  it('uses the rediss scheme when the database has TLS enabled', () => {
    expect(spokeRedisUrl({ ...target, tls: true }, 'z1', 'pw')).toBe('rediss://brokkr-spoke-z1:pw@db.example.com:6380');
  });

  it('uses the plain redis scheme when the database has no TLS', () => {
    expect(spokeRedisUrl({ ...target, tls: false }, 'z1', 'pw')).toBe('redis://brokkr-spoke-z1:pw@db.example.com:6380');
  });

  it('throws when the database reports no public endpoint', () => {
    expect(() => spokeRedisUrl({ databaseId: 2, publicEndpoint: undefined, tls: true }, 'z1', 'pw')).toThrow(
      'RedisCloud database 2 reports no public endpoint',
    );
  });

  it('percent-encodes URL-significant characters in the password, pinning the decode contract', () => {
    expect(spokeRedisUrl({ ...target, tls: true }, 'z1', 'Ab=cd?#@%')).toBe(
      'rediss://brokkr-spoke-z1:Ab%3Dcd%3F%23%40%@db.example.com:6380',
    );
  });
});
