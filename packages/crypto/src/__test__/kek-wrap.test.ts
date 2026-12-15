import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { deriveKekWrappingKey, KEK_WRAP_KEY_BYTES, unwrapWithKek, wrapWithKek } from '../kek-wrap';

const KEK = randomBytes(KEK_WRAP_KEY_BYTES);
const INFO_LABEL = 'kek-wrap-test-v1';
const AAD = 'test-slot';

describe('kek-wrap', () => {
  it('round-trips a plaintext through wrap and unwrap', () => {
    const key = deriveKekWrappingKey(KEK, INFO_LABEL);
    const plaintext = randomBytes(48);
    expect(unwrapWithKek(key, wrapWithKek(key, plaintext, AAD), AAD).equals(plaintext)).toBe(true);
  });

  it('domain-separates derived keys by info label and never returns the raw KEK', () => {
    const key = deriveKekWrappingKey(KEK, INFO_LABEL);
    expect(key.equals(deriveKekWrappingKey(KEK, INFO_LABEL))).toBe(true);
    expect(key.equals(deriveKekWrappingKey(KEK, 'another-label'))).toBe(false);
    expect(key.equals(KEK)).toBe(false);
  });

  it('rejects unwrap under a different AAD', () => {
    const key = deriveKekWrappingKey(KEK, INFO_LABEL);
    const blob = wrapWithKek(key, randomBytes(48), AAD);
    expect(() => unwrapWithKek(key, blob, 'other-slot')).toThrow();
  });

  it('rejects a tampered blob', () => {
    const key = deriveKekWrappingKey(KEK, INFO_LABEL);
    const raw = Buffer.from(wrapWithKek(key, randomBytes(48), AAD), 'base64');
    raw.writeUInt8(raw.readUInt8(raw.length - 1) ^ 0xff, raw.length - 1);
    expect(() => unwrapWithKek(key, raw.toString('base64'), AAD)).toThrow();
  });
});
