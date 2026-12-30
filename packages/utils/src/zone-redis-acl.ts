export const ZONE_ACL_USERNAME_PREFIX = 'brokkr-spoke-';

export const zoneAclUsername = (zoneId: string): string => `${ZONE_ACL_USERNAME_PREFIX}${zoneId}`;

/** Serializes zone delete, archive and init with Redis ACL rotation and DHCP changes. Every writer MUST use this key; the advisory lock only serializes byte-identical keys. */
export const zoneAclLockKey = (zoneId: string): string => `zone_redis_acl:${zoneId}`;

export function zoneIdFromAclUsername(username: string): string | null {
  return username.startsWith(ZONE_ACL_USERNAME_PREFIX) ? username.slice(ZONE_ACL_USERNAME_PREFIX.length) : null;
}

export function zoneAclRuleTokens(zoneId: string): string[] {
  return [`~${zoneId}:*`, `&${zoneId}:*`, '+@all', '-@admin', '-@dangerous', '+info'];
}

/** Redis Cloud allows every pub/sub channel unless the rule has `resetchannels`, which must come before `&<zoneId>:*`; it expects command categories before key patterns. */
export function zoneAclRedisCloudRuleTokens(zoneId: string): string[] {
  return ['+@all', '-@admin', '-@dangerous', '+info', 'resetchannels', `~${zoneId}:*`, `&${zoneId}:*`];
}

const PASSWORD_LENGTH = 24;
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const NUMERIC = '0123456789';
const SPECIAL = '!#$&*+-=?_~';
const ALL = LOWER + UPPER + NUMERIC + SPECIAL;

export type RandomInt = (max: number) => number;

export function generateZoneAclPassword(randomInt: RandomInt): string {
  const pick = (charset: string, count: number): string[] =>
    Array.from({ length: count }, () => charset.charAt(randomInt(charset.length)));

  const chars = [
    ...pick(LOWER, 7),
    ...pick(UPPER, 7),
    ...pick(NUMERIC, 7),
    ...pick(SPECIAL, 1),
    ...pick(ALL, PASSWORD_LENGTH - 22),
  ];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = chars[i]!;
    chars[i] = chars[j]!;
    chars[j] = tmp;
  }
  return chars.join('');
}
