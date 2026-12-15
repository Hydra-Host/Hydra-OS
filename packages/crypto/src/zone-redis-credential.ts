import { Buffer } from 'node:buffer';

import { AtRestEncryptionError, AtRestEncryptor, atRestKeysEqual } from './at-rest';
import { zoneZctrlSetupAad } from './zone-zctrl-setup-aad';

// Keyed by ZONE_REDIS_CREDENTIAL_KEY, never ZONE_SECRETS_AT_REST_KEY. A class, not an AtRestEncryptor: its private
// field makes the type nominal, so the compiler refuses the wrong encryptor. Key rules are the at-rest key's.
export class ZoneRedisCredentialEncryptor {
  private readonly inner: AtRestEncryptor;

  /** @param keyB64 base64-encoded 32-byte key. Throws an AtRestEncryptionError that never carries key material. */
  constructor(keyB64: string) {
    try {
      this.inner = new AtRestEncryptor(keyB64);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AtRestEncryptionError(
        `Invalid zone Redis credential key: ${message.replace(/^Invalid at-rest key: /, '')}`,
      );
    }
  }

  encrypt(plaintext: string, aad?: Buffer): string {
    return this.inner.encrypt(plaintext, aad);
  }

  decrypt(envelopeB64: string, aad?: Buffer): string {
    return this.inner.decrypt(envelopeB64, aad);
  }
}

// One key under both names undoes the split. Compares decoded bytes; the error names both settings, never a value.
export function assertZoneRedisCredentialKeyDistinct(redisCredentialKeyB64: string, atRestKeyB64: string): void {
  if (atRestKeysEqual(redisCredentialKeyB64, atRestKeyB64)) {
    throw new AtRestEncryptionError(
      'ZONE_REDIS_CREDENTIAL_KEY must differ from ZONE_SECRETS_AT_REST_KEY: the two keys are split so the hub can hold the Redis one without the other',
    );
  }
}

/** What a zone controller reads as REDIS_URL, REDIS_PREFIX and BRIDGE_AT_REST_KEY. Plaintext: memory only. */
export interface ZoneRedisCredential {
  redisUrl: string;
  redisPrefix: string;
  redisEncryptionKey: string;
}

/** The three encrypted columns of the zone controller setup row that hold a {@link ZoneRedisCredential}. */
export interface ZoneRedisCredentialColumns {
  redisUrlEncrypted: string | null;
  redisPrefixEncrypted: string | null;
  redisEncryptionKeyEncrypted: string | null;
}

/** Encrypts all three parts, each bound to its zone and column (a part copied elsewhere fails GCM authentication). */
export function encryptZoneRedisCredential(
  encryptor: ZoneRedisCredentialEncryptor,
  zoneId: string,
  credential: ZoneRedisCredential,
): { redisUrlEncrypted: string; redisPrefixEncrypted: string; redisEncryptionKeyEncrypted: string } {
  for (const [name, value] of Object.entries(credential)) {
    if (typeof value !== 'string' || value === '') {
      throw new AtRestEncryptionError(`zone Redis credential part ${name} must be a non-empty string`);
    }
  }
  return {
    redisUrlEncrypted: encryptor.encrypt(
      credential.redisUrl,
      zoneZctrlSetupAad({ zoneId, column: 'redisUrlEncrypted' }),
    ),
    redisPrefixEncrypted: encryptor.encrypt(
      credential.redisPrefix,
      zoneZctrlSetupAad({ zoneId, column: 'redisPrefixEncrypted' }),
    ),
    redisEncryptionKeyEncrypted: encryptor.encrypt(
      credential.redisEncryptionKey,
      zoneZctrlSetupAad({ zoneId, column: 'redisEncryptionKeyEncrypted' }),
    ),
  };
}

/** Decrypts the credential, or null when all three columns are empty (not provisioned, or revoked). A partly filled trio is corrupt and throws. */
export function decryptZoneRedisCredential(
  encryptor: ZoneRedisCredentialEncryptor,
  zoneId: string,
  columns: ZoneRedisCredentialColumns,
): ZoneRedisCredential | null {
  const { redisUrlEncrypted, redisPrefixEncrypted, redisEncryptionKeyEncrypted } = columns;
  const present = [redisUrlEncrypted, redisPrefixEncrypted, redisEncryptionKeyEncrypted].filter(
    (column) => column !== null,
  ).length;
  if (present === 0) return null;
  if (redisUrlEncrypted === null || redisPrefixEncrypted === null || redisEncryptionKeyEncrypted === null) {
    throw new AtRestEncryptionError(`the Redis credential columns of zone ${zoneId} are partly empty`);
  }
  return {
    redisUrl: encryptor.decrypt(redisUrlEncrypted, zoneZctrlSetupAad({ zoneId, column: 'redisUrlEncrypted' })),
    redisPrefix: encryptor.decrypt(redisPrefixEncrypted, zoneZctrlSetupAad({ zoneId, column: 'redisPrefixEncrypted' })),
    redisEncryptionKey: encryptor.decrypt(
      redisEncryptionKeyEncrypted,
      zoneZctrlSetupAad({ zoneId, column: 'redisEncryptionKeyEncrypted' }),
    ),
  };
}
