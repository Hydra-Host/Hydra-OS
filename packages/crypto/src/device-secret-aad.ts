import { Buffer } from 'node:buffer';

import { assertKeyGen, assertNonEmptyStrings, serializeAadFlat } from './aad-internal';

export const DEVICE_SECRET_AAD_VERSION = 1;

/** `zoneKeyId` binds the blob to the sealing enrollment beyond `keyGen` — a blob can never open under a different enrollment even with matching generations. */
export interface DeviceSecretAadFields {
  zoneId: string;
  zoneKeyId: string;
  deviceId: string;
  purpose: string;
  kind: string;
  keyGen: number;
}

export function deviceSecretAad(fields: DeviceSecretAadFields): Buffer {
  assertNonEmptyStrings('deviceSecretAad', fields, ['zoneId', 'zoneKeyId', 'deviceId', 'purpose', 'kind']);
  assertKeyGen('deviceSecretAad', fields.keyGen);
  return serializeAadFlat({
    aad_v: DEVICE_SECRET_AAD_VERSION,
    device_id: fields.deviceId,
    key_gen: fields.keyGen,
    purpose: 'device-secret',
    secret_kind: fields.kind,
    secret_purpose: fields.purpose,
    zone_id: fields.zoneId,
    zone_key_id: fields.zoneKeyId,
  });
}
