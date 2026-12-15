// AES-256-GCM at-rest column encryption; envelope base64(nonce(12)|ciphertext|tag(16))
// mirrors the zone controller's redis-encryptor byte-for-byte. Only tests may fix the nonce factory.

import { Buffer } from 'node:buffer';
import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';

const NONCE_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;

export type AtRestNonceFactory = () => Buffer;

// Message never carries key material, plaintext, or ciphertext.
export class AtRestEncryptionError extends Error {
  constructor(message: string, options: ErrorOptions = {}) {
    super(message, options);
    this.name = 'AtRestEncryptionError';
  }
}

function decodeBase64Strict(s: string): Buffer {
  const stripped = s.replace(/[^A-Za-z0-9+/=]/g, '');
  const eqIdx = stripped.indexOf('=');
  const data = eqIdx === -1 ? stripped : stripped.slice(0, eqIdx);
  const dataLen = data.length;
  if (dataLen % 4 === 1) {
    throw new Error(
      `Invalid base64-encoded string: number of data characters (${dataLen}) cannot be 1 more than a multiple of 4`,
    );
  }
  if (dataLen % 4 !== 0 && stripped.length % 4 !== 0) {
    throw new Error('Incorrect padding');
  }
  return Buffer.from(data, 'base64');
}

function parseAtRestKey(keyB64: string): Buffer {
  let keyBytes: Buffer;
  try {
    keyBytes = decodeBase64Strict(keyB64);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new AtRestEncryptionError(`Invalid at-rest key: ${message}`);
  }
  if (keyBytes.length !== KEY_LEN) {
    throw new AtRestEncryptionError(`Invalid at-rest key: Key must be ${KEY_LEN} bytes, got ${keyBytes.length}`);
  }
  return keyBytes;
}

// Package-internal (not in the index): true when two keys decode to the same bytes. A malformed key throws as the
// constructor does, and no message carries key material.
export function atRestKeysEqual(aB64: string, bB64: string): boolean {
  return timingSafeEqual(parseAtRestKey(aB64), parseAtRestKey(bB64));
}

export class AtRestEncryptor {
  private readonly key: Buffer;
  private readonly nonceFactory: AtRestNonceFactory;

  /** @param keyB64 base64-encoded 32-byte key (from the owning app's env). */
  constructor(keyB64: string, nonceFactory?: AtRestNonceFactory) {
    this.key = parseAtRestKey(keyB64);
    this.nonceFactory = nonceFactory ?? (() => randomBytes(NONCE_LEN));
  }

  /** `aad` binds the envelope to its storage context (e.g. row + column): GCM then refuses
   * the ciphertext anywhere else. Decrypt must present the exact same bytes — or none. */
  encrypt(plaintext: string, aad?: Buffer): string {
    const nonce = this.nonceFactory();
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce, { authTagLength: TAG_LEN });
    if (aad !== undefined) cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([nonce, ciphertext, tag]).toString('base64');
  }

  decrypt(envelopeB64: string, aad?: Buffer): string {
    try {
      const raw = decodeBase64Strict(envelopeB64);
      if (raw.length < NONCE_LEN + TAG_LEN) {
        throw new Error('envelope too short');
      }
      const nonce = raw.subarray(0, NONCE_LEN);
      const ciphertext = raw.subarray(NONCE_LEN, raw.length - TAG_LEN);
      const tag = raw.subarray(raw.length - TAG_LEN);
      const decipher = createDecipheriv('aes-256-gcm', this.key, nonce, { authTagLength: TAG_LEN });
      if (aad !== undefined) decipher.setAAD(aad);
      decipher.setAuthTag(tag);
      const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return plaintext.toString('utf8');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AtRestEncryptionError(`Decryption failed: ${message}`);
    }
  }
}
