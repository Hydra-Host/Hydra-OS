export {
  AES_KEY_SIZE,
  INFO,
  KEY_SIZE,
  NONCE_SIZE,
  TAG_SIZE,
  derivePublicKey,
  open,
  seal,
  type SealedEnvelope,
} from './auth-dh';

export { sealDeterministic } from './seal-deterministic';

export { REQUIRED_FIELDS, SUPPORTED_AAD_VERSIONS, VALID_DIRECTIONS, canonicalizeAad, type Aad } from './aad';

// AtRestNonceFactory and sealWithEphemeral stay internal: a caller-chosen nonce or ephemeral key is a test-only escape hatch, not package API.
export { AtRestEncryptionError, AtRestEncryptor } from './at-rest';

export { DEVICE_SECRET_AAD_VERSION, deviceSecretAad, type DeviceSecretAadFields } from './device-secret-aad';

export { ZONE_CONFIG_ATOM_AAD_VERSION, zoneConfigAtomAad, type ZoneConfigAtomAadFields } from './zone-config-atom-aad';

export {
  ZONE_BRIDGE_SETUP_AAD_VERSION,
  ZONE_ZCTRL_SETUP_AAD_VERSION,
  zoneBridgeSetupAad,
  zoneZctrlSetupAad,
  type ZoneBridgeSetupAadFields,
  type ZoneBridgeSetupColumn,
  type ZoneZctrlSetupAadFields,
  type ZoneZctrlSetupColumn,
} from './zone-zctrl-setup-aad';

export {
  ZoneRedisCredentialEncryptor,
  assertZoneRedisCredentialKeyDistinct,
  decryptZoneRedisCredential,
  encryptZoneRedisCredential,
  type ZoneRedisCredential,
  type ZoneRedisCredentialColumns,
} from './zone-redis-credential';

export { sshKeyFingerprint } from './ssh-key-fingerprint';

export { SealKeyUnknownError, SealOpenError, type SealDirection, type SealErrorContext } from './errors';

export { KEK_WRAP_KEY_BYTES, deriveKekWrappingKey, unwrapWithKek, wrapWithKek } from './kek-wrap';

export type { SealOpenErrorInit } from './errors';

export {
  CURRENT_AAD_VERSION,
  CURRENT_ENVELOPE_VERSION,
  DIRECTION_HUB_TO_ZCTRL,
  DIRECTION_ZCTRL_TO_HUB,
  FRESHNESS_WINDOW_MS,
  REASON_FUTURE_SKEW,
  REASON_KEY_UNKNOWN,
  REASON_MALFORMED_ENVELOPE,
  REASON_ROUTING_MISMATCH,
  REASON_SEAL_FAILED,
  REASON_STALE,
  REASON_TAMPER,
  SKEW_TOLERANCE_MS,
  isSealedEnvelope,
} from './envelope';
