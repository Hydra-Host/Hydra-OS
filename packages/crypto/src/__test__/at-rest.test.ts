import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { AtRestEncryptionError, AtRestEncryptor } from '../at-rest';

const KEY_B64 = randomBytes(32).toString('base64');

describe('AtRestEncryptor — key validation', () => {
  it('rejects a key that is not 32 bytes', () => {
    expect(() => new AtRestEncryptor(randomBytes(16).toString('base64'))).toThrow(AtRestEncryptionError);
    expect(() => new AtRestEncryptor(randomBytes(33).toString('base64'))).toThrow(/32 bytes/);
  });

  it('rejects malformed base64', () => {
    expect(() => new AtRestEncryptor('a')).toThrow(AtRestEncryptionError);
  });
});

describe('AtRestEncryptor — round trip', () => {
  it('decrypts what it encrypted', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    for (const plaintext of ['', 'secret', 'ünïcode ✓', 'a'.repeat(10_000)]) {
      expect(enc.decrypt(enc.encrypt(plaintext))).toBe(plaintext);
    }
  });

  it('round-trips multi-line PEM-shaped material', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    const pem = `-----HEADER-----\n${randomBytes(96).toString('base64')}\n-----FOOTER-----\n`;
    expect(enc.decrypt(enc.encrypt(pem))).toBe(pem);
  });

  it('produces distinct envelopes for the same plaintext (random nonce)', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    expect(enc.encrypt('same')).not.toBe(enc.encrypt('same'));
  });

  it('envelope layout is base64(nonce(12) | ciphertext | tag(16))', () => {
    const enc = new AtRestEncryptor(KEY_B64, () => Buffer.alloc(12, 7));
    const raw = Buffer.from(enc.encrypt('abc'), 'base64');
    expect(raw.subarray(0, 12)).toEqual(Buffer.alloc(12, 7));
    expect(raw.length).toBe(12 + 3 + 16);
  });
});

describe('AtRestEncryptor — failure modes', () => {
  it('rejects tampered ciphertext', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    const raw = Buffer.from(enc.encrypt('secret'), 'base64');
    raw.writeUInt8(raw.readUInt8(14) ^ 0xff, 14);
    expect(() => enc.decrypt(raw.toString('base64'))).toThrow(AtRestEncryptionError);
  });

  it('rejects decryption under a different key', () => {
    const envelope = new AtRestEncryptor(KEY_B64).encrypt('secret');
    const other = new AtRestEncryptor(randomBytes(32).toString('base64'));
    expect(() => other.decrypt(envelope)).toThrow(AtRestEncryptionError);
  });

  it('rejects envelopes shorter than nonce + tag', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    expect(() => enc.decrypt(Buffer.alloc(10).toString('base64'))).toThrow(/too short/);
  });

  it('rejects malformed base64 envelopes', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    expect(() => enc.decrypt('a')).toThrow(AtRestEncryptionError);
  });
});

describe('AtRestEncryptor — AAD binding', () => {
  const AAD = Buffer.from('{"purpose":"test","zone_id":"z1"}', 'utf8');

  it('round-trips when encrypt and decrypt present the same AAD', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    expect(enc.decrypt(enc.encrypt('secret', AAD), AAD)).toBe('secret');
  });

  it('rejects decryption under a different AAD', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    const envelope = enc.encrypt('secret', AAD);
    expect(() => enc.decrypt(envelope, Buffer.from('other'))).toThrow(AtRestEncryptionError);
  });

  it('rejects an AAD-bound envelope decrypted without the AAD', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    expect(() => enc.decrypt(enc.encrypt('secret', AAD))).toThrow(AtRestEncryptionError);
  });

  it('rejects an unbound envelope decrypted with an AAD', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    expect(() => enc.decrypt(enc.encrypt('secret'), AAD)).toThrow(AtRestEncryptionError);
  });

  it('leaves the no-AAD path unchanged (existing envelopes still open)', () => {
    const enc = new AtRestEncryptor(KEY_B64);
    expect(enc.decrypt(enc.encrypt('secret'))).toBe('secret');
  });
});
