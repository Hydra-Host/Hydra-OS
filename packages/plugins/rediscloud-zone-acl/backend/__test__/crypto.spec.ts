import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { unwrapSecret, wrapSecret } from '../crypto';

const KEK_HEX = randomBytes(32).toString('hex');

describe('crypto', () => {
  it('round-trips a known plaintext', () => {
    const plaintext = 'brokkr-spoke-secret-value';
    expect(unwrapSecret(KEK_HEX, 'z1', 'password', wrapSecret(KEK_HEX, 'z1', 'password', plaintext))).toBe(plaintext);
  });

  it('rejects a tampered blob', () => {
    const blob = wrapSecret(KEK_HEX, 'z1', 'password', 'sensitive');
    const raw = Buffer.from(blob, 'base64');
    const last = raw.at(-1);
    if (last === undefined) throw new Error('expected a non-empty blob');
    raw[raw.length - 1] = last ^ 0xff;
    expect(() => unwrapSecret(KEK_HEX, 'z1', 'password', raw.toString('base64'))).toThrow();
  });

  it('rejects a non-32-byte kek', () => {
    expect(() => wrapSecret(randomBytes(16).toString('hex'), 'z1', 'password', 'x')).toThrow();
  });

  it('produces distinct ciphertexts for the same plaintext', () => {
    const plaintext = 'repeatable';
    expect(wrapSecret(KEK_HEX, 'z1', 'password', plaintext)).not.toBe(
      wrapSecret(KEK_HEX, 'z1', 'password', plaintext),
    );
  });

  it('rejects a blob unwrapped under a different zone id', () => {
    const blob = wrapSecret(KEK_HEX, 'z1', 'password', 'sensitive');
    expect(() => unwrapSecret(KEK_HEX, 'z2', 'password', blob)).toThrow();
  });

  it('rejects a blob unwrapped under a different field label', () => {
    const blob = wrapSecret(KEK_HEX, 'z1', 'password', 'sensitive');
    expect(() => unwrapSecret(KEK_HEX, 'z1', 'encKey', blob)).toThrow();
  });
});
