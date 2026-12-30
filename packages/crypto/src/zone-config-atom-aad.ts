import { Buffer } from 'node:buffer';

import { assertKeyGen, assertNonEmptyStrings, serializeAadFlat } from './aad-internal';

export const ZONE_CONFIG_ATOM_AAD_VERSION = 1;

/** `atomKey` is the unprefixed Redis key the record is stored under. The record's write time is deliberately not bound. */
export interface ZoneConfigAtomAadFields {
  zoneId: string;
  zoneKeyId: string;
  keyGen: number;
  atomKey: string;
}

/** Binds a sealed config record to its zone, enrollment generation and Redis key (same canonical form as
 * deviceSecretAad): a record copied to another key or zone fails to open. */
export function zoneConfigAtomAad(fields: ZoneConfigAtomAadFields): Buffer {
  assertNonEmptyStrings('zoneConfigAtomAad', fields, ['zoneId', 'zoneKeyId', 'atomKey']);
  assertKeyGen('zoneConfigAtomAad', fields.keyGen);
  return serializeAadFlat({
    aad_v: ZONE_CONFIG_ATOM_AAD_VERSION,
    atom_key: fields.atomKey,
    key_gen: fields.keyGen,
    purpose: 'zone-config-atom',
    zone_id: fields.zoneId,
    zone_key_id: fields.zoneKeyId,
  });
}
