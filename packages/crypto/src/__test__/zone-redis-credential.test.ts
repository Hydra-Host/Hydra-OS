import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { AtRestEncryptionError, AtRestEncryptor } from '../at-rest';
import {
  ZoneRedisCredentialEncryptor,
  assertZoneRedisCredentialKeyDistinct,
  decryptZoneRedisCredential,
  encryptZoneRedisCredential,
} from '../zone-redis-credential';
import { zoneZctrlSetupAad } from '../zone-zctrl-setup-aad';

const ZONE_ID = '123e4567-e89b-12d3-a456-426614174000';
const credential = { redisUrl: 'rediss://u:p@redis.test:6380', redisPrefix: ZONE_ID, redisEncryptionKey: 'a2V5' };
const newKey = () => randomBytes(32).toString('base64');
const encryptor = () => new ZoneRedisCredentialEncryptor(newKey());

describe('zone Redis credential columns', () => {
  it('round-trips all three parts', () => {
    const e = encryptor();
    expect(decryptZoneRedisCredential(e, ZONE_ID, encryptZoneRedisCredential(e, ZONE_ID, credential))).toEqual(
      credential,
    );
  });

  it('keeps no plaintext in the stored columns', () => {
    const columns = encryptZoneRedisCredential(encryptor(), ZONE_ID, credential);
    for (const value of Object.values(columns)) {
      for (const plain of Object.values(credential)) expect(value).not.toContain(plain);
    }
  });

  it('returns null when all three columns are empty', () => {
    const empty = { redisUrlEncrypted: null, redisPrefixEncrypted: null, redisEncryptionKeyEncrypted: null };
    expect(decryptZoneRedisCredential(encryptor(), ZONE_ID, empty)).toBeNull();
  });

  it('refuses a partly filled trio', () => {
    const e = encryptor();
    const columns = encryptZoneRedisCredential(e, ZONE_ID, credential);
    expect(() => decryptZoneRedisCredential(e, ZONE_ID, { ...columns, redisPrefixEncrypted: null })).toThrow(/partly/);
  });

  it('fails closed when a part is moved to another zone or another column', () => {
    const e = encryptor();
    const columns = encryptZoneRedisCredential(e, ZONE_ID, credential);
    expect(() => decryptZoneRedisCredential(e, 'another-zone', columns)).toThrow();
    expect(() =>
      decryptZoneRedisCredential(e, ZONE_ID, { ...columns, redisUrlEncrypted: columns.redisPrefixEncrypted }),
    ).toThrow();
  });

  it('refuses to encrypt an empty part', () => {
    expect(() => encryptZoneRedisCredential(encryptor(), ZONE_ID, { ...credential, redisPrefix: '' })).toThrow(
      /redisPrefix/,
    );
  });

  it('cannot be opened with the at-rest key, nor open an envelope made under it', () => {
    const redisKey = newKey();
    const atRestKey = newKey();
    const columns = encryptZoneRedisCredential(new ZoneRedisCredentialEncryptor(redisKey), ZONE_ID, credential);
    // The same bytes under another key fail GCM authentication, so the at-rest key reads none of the three columns.
    expect(() => decryptZoneRedisCredential(new ZoneRedisCredentialEncryptor(atRestKey), ZONE_ID, columns)).toThrow(
      AtRestEncryptionError,
    );
    const underAtRest = new AtRestEncryptor(atRestKey).encrypt(
      credential.redisUrl,
      zoneZctrlSetupAad({ zoneId: ZONE_ID, column: 'redisUrlEncrypted' }),
    );
    expect(() =>
      decryptZoneRedisCredential(new ZoneRedisCredentialEncryptor(redisKey), ZONE_ID, {
        ...columns,
        redisUrlEncrypted: underAtRest,
      }),
    ).toThrow(AtRestEncryptionError);
  });
});

describe('ZoneRedisCredentialEncryptor key rules', () => {
  it('accepts exactly 32 base64 bytes and rejects anything else, naming the setting but never the key', () => {
    expect(() => new ZoneRedisCredentialEncryptor(newKey())).not.toThrow();
    const wrongLength = randomBytes(16).toString('base64');
    for (const bad of ['', 'AAAA', 'not base64 at all!!', wrongLength, randomBytes(33).toString('base64')]) {
      let message = '';
      try {
        new ZoneRedisCredentialEncryptor(bad);
      } catch (error) {
        expect(error).toBeInstanceOf(AtRestEncryptionError);
        message = (error as Error).message;
      }
      expect(message).toMatch(/^Invalid zone Redis credential key: /);
      if (bad !== '') expect(message).not.toContain(bad);
    }
  });

  it('matches the at-rest key rules for every input', () => {
    for (const bad of ['', 'AAAA', 'not base64 at all!!', randomBytes(31).toString('base64')]) {
      expect(() => new AtRestEncryptor(bad)).toThrow();
      expect(() => new ZoneRedisCredentialEncryptor(bad)).toThrow();
    }
  });
});

describe('assertZoneRedisCredentialKeyDistinct', () => {
  it('passes for two different keys', () => {
    expect(() => assertZoneRedisCredentialKeyDistinct(newKey(), newKey())).not.toThrow();
  });

  it('refuses the same key, also when only stray whitespace differs', () => {
    const key = Buffer.alloc(32, 7).toString('base64');
    expect(() => assertZoneRedisCredentialKeyDistinct(key, key)).toThrow(/must differ/);
    expect(() => assertZoneRedisCredentialKeyDistinct(key, `${key}\n`)).toThrow(/must differ/);
  });

  it('says which two settings clash and never prints a value', () => {
    const key = newKey();
    let message = '';
    try {
      assertZoneRedisCredentialKeyDistinct(key, key);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('ZONE_REDIS_CREDENTIAL_KEY');
    expect(message).toContain('ZONE_SECRETS_AT_REST_KEY');
    expect(message).not.toContain(key);
  });

  it('rejects a malformed key rather than treating it as distinct', () => {
    expect(() => assertZoneRedisCredentialKeyDistinct('AAAA', newKey())).toThrow(AtRestEncryptionError);
  });
});
