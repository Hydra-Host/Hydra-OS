import { Buffer } from 'node:buffer';

import { assertNonEmptyStrings, serializeAadFlat } from './aad-internal';

export const ZONE_ZCTRL_SETUP_AAD_VERSION = 1;

/** The encrypted columns of the zone controller setup row; a union, so a typo'd column is a compile error. */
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
  assertNonEmptyStrings('zoneZctrlSetupAad', fields, ['zoneId', 'column']);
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
