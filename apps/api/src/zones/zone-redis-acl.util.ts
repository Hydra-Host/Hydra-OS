import { createHash, randomInt } from 'node:crypto';

import {
  generateZoneAclPassword as generatePassword,
  ZONE_ACL_USERNAME_PREFIX,
  zoneAclRuleTokens,
  zoneAclUsername,
  zoneIdFromAclUsername,
} from '@repo/utils';

export { ZONE_ACL_USERNAME_PREFIX, zoneAclUsername, zoneIdFromAclUsername };

export const REDIS_ACL_MANAGEMENT_FLAG = 'REDIS_ACL_MANAGEMENT_ENABLED';

export function zoneAclSetUserArgs(zoneId: string, passwordSha256Hex: string): string[] {
  return ['SETUSER', zoneAclUsername(zoneId), 'reset', 'on', `#${passwordSha256Hex}`, ...zoneAclRuleTokens(zoneId)];
}

export function generateZoneAclPassword(): string {
  return generatePassword(randomInt);
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
