import { describe, expect, it } from 'vitest';
import {
  generateZoneAclPassword,
  ZONE_ACL_USERNAME_PREFIX,
  zoneAclLockKey,
  zoneAclRedisCloudRuleTokens,
  zoneAclRuleTokens,
  zoneAclUsername,
  zoneIdFromAclUsername,
} from '../zone-redis-acl';

const ZONE_ID = 'zone-123';

describe('zone acl username scheme', () => {
  it('builds a prefixed username', () => {
    expect(zoneAclUsername(ZONE_ID)).toBe(`${ZONE_ACL_USERNAME_PREFIX}${ZONE_ID}`);
  });

  it('extracts zone ids only from managed usernames', () => {
    expect(zoneIdFromAclUsername(zoneAclUsername(ZONE_ID))).toBe(ZONE_ID);
    expect(zoneIdFromAclUsername('default')).toBeNull();
    expect(zoneIdFromAclUsername('some-other-user')).toBeNull();
  });
});

describe('zoneAclLockKey', () => {
  it('pins the advisory-lock key that every zone delete, archive, init and ACL writer serializes on', () => {
    expect(zoneAclLockKey(ZONE_ID)).toBe('zone_redis_acl:zone-123');
    expect(zoneAclLockKey('123e4567-e89b-12d3-a456-426614174000')).toBe(
      'zone_redis_acl:123e4567-e89b-12d3-a456-426614174000',
    );
  });
});

describe('zoneAclRuleTokens', () => {
  it('grants only the keys and channels of the zone, without KEYS', () => {
    expect(zoneAclRuleTokens(ZONE_ID)).toEqual([
      `~${ZONE_ID}:*`,
      `&${ZONE_ID}:*`,
      '+@all',
      '-@admin',
      '-@dangerous',
      '+info',
    ]);
  });
});

describe('zoneAclRedisCloudRuleTokens', () => {
  it('emits the Redis Cloud rule set: categories first, then resetchannels before the zone patterns', () => {
    expect(zoneAclRedisCloudRuleTokens(ZONE_ID)).toEqual([
      '+@all',
      '-@admin',
      '-@dangerous',
      '+info',
      'resetchannels',
      `~${ZONE_ID}:*`,
      `&${ZONE_ID}:*`,
    ]);
  });

  it('closes the permissive Redis Cloud channel default before it names the zone channels', () => {
    const tokens = zoneAclRedisCloudRuleTokens(ZONE_ID);
    expect(tokens.filter((token) => token.startsWith('&'))).toEqual([`&${ZONE_ID}:*`]);
    expect(tokens.indexOf('resetchannels')).toBeGreaterThanOrEqual(0);
    expect(tokens.indexOf('resetchannels')).toBeLessThan(tokens.indexOf(`&${ZONE_ID}:*`));
  });

  it('carries the same grants as the Redis ACL rule set plus resetchannels', () => {
    expect([...zoneAclRedisCloudRuleTokens(ZONE_ID)].sort()).toEqual(
      [...zoneAclRuleTokens(ZONE_ID), 'resetchannels'].sort(),
    );
  });
});

describe('generateZoneAclPassword', () => {
  const randomInt = (max: number): number => Math.floor(Math.random() * max);

  it('satisfies the 24-char terraform policy across many draws', () => {
    for (let i = 0; i < 50; i++) {
      const password = generateZoneAclPassword(randomInt);
      expect(password).toHaveLength(24);
      expect(password.match(/[a-z]/g)?.length ?? 0).toBeGreaterThanOrEqual(7);
      expect(password.match(/[A-Z]/g)?.length ?? 0).toBeGreaterThanOrEqual(7);
      expect(password.match(/[0-9]/g)?.length ?? 0).toBeGreaterThanOrEqual(7);
      expect(password.match(/[!#$&*+\-=?_~]/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(password).toMatch(/^[a-zA-Z0-9!#$&*+\-=?_~]+$/);
    }
  });
});
