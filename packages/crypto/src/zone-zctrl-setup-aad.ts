import { Buffer } from 'node:buffer';

import { isNonEmptyString, serializeAadFlat } from './aad-internal';

export const ZONE_ZCTRL_SETUP_AAD_VERSION = 1;

/** The encrypted columns of the zone controller setup row: the four setup secrets and the three-part zone Redis
 * credential. The union (not a free string) makes a typo'd column name a compile error instead of a permanently
 * undecryptable envelope. */
export type ZoneZctrlSetupColumn =
  | 'secretIdEncrypted'
  | 'userPasswordEncrypted'
  | 'ipmiPasswordEncrypted'
  | 'sshPrivateKeyEncrypted'
  | 'redisUrlEncrypted'
  | 'redisPrefixEncrypted'
  | 'redisEncryptionKeyEncrypted';

export interface ZoneZctrlSetupAadFields {
  zoneId: string;
  column: ZoneZctrlSetupColumn;
}

/** Binds a zone controller setup envelope to its row and column (same canonical form as
 * deviceSecretAad): copying ciphertext to another zone's row or another column fails closed. */
export function zoneZctrlSetupAad(fields: ZoneZctrlSetupAadFields): Buffer {
  for (const key of ['zoneId', 'column'] as const) {
    if (!isNonEmptyString(fields[key])) {
      throw new Error(`zoneZctrlSetupAad.${key} must be a non-empty string`);
    }
  }
  return serializeAadFlat({
    aad_v: ZONE_ZCTRL_SETUP_AAD_VERSION,
    column: fields.column,
    purpose: 'zone-bridge-setup',
    zone_id: fields.zoneId,
  });
}

/** @deprecated Use `ZONE_ZCTRL_SETUP_AAD_VERSION`. The value stays 1: it is an AAD byte. */
export const ZONE_BRIDGE_SETUP_AAD_VERSION = ZONE_ZCTRL_SETUP_AAD_VERSION;
/** @deprecated Use `ZoneZctrlSetupColumn`. */
export type ZoneBridgeSetupColumn = ZoneZctrlSetupColumn;
/** @deprecated Use `ZoneZctrlSetupAadFields`. */
export type ZoneBridgeSetupAadFields = ZoneZctrlSetupAadFields;
/** @deprecated Use `zoneZctrlSetupAad`. */
export const zoneBridgeSetupAad = zoneZctrlSetupAad;
