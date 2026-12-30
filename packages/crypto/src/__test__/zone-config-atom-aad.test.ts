import { Buffer } from 'node:buffer';

import { describe, expect, it } from 'vitest';

import { deviceSecretAad } from '../device-secret-aad';
import { ZONE_CONFIG_ATOM_AAD_VERSION, zoneConfigAtomAad, type ZoneConfigAtomAadFields } from '../zone-config-atom-aad';

function fields(overrides: Partial<ZoneConfigAtomAadFields> = {}): ZoneConfigAtomAadFields {
  return {
    zoneId: 'zone-1',
    zoneKeyId: 'enrollment-1',
    keyGen: 1,
    atomKey: 'prefix:p1:config:dhcp',
    ...overrides,
  };
}

function withField(field: keyof ZoneConfigAtomAadFields, value: unknown): ZoneConfigAtomAadFields {
  const input = fields();
  Reflect.set(input, field, value);
  return input;
}

describe('zoneConfigAtomAad — encoding', () => {
  it('emits keys in lexicographic order with no whitespace', () => {
    expect(zoneConfigAtomAad(fields()).toString('utf8')).toBe(
      '{"aad_v":1,"atom_key":"prefix:p1:config:dhcp","key_gen":1,"purpose":"zone-config-atom",' +
        '"zone_id":"zone-1","zone_key_id":"enrollment-1"}',
    );
  });

  it('emits keyGen as a JSON number', () => {
    const out = zoneConfigAtomAad(fields({ keyGen: 42 })).toString('utf8');
    expect(out).toContain('"key_gen":42');
    expect(out).not.toContain('"key_gen":"42"');
  });

  it('uses aad version 1', () => {
    expect(ZONE_CONFIG_ATOM_AAD_VERSION).toBe(1);
    expect(zoneConfigAtomAad(fields()).toString('utf8')).toContain('"aad_v":1');
  });

  it('is byte-identical regardless of field declaration order', () => {
    const reordered = zoneConfigAtomAad({ atomKey: 'k', keyGen: 3, zoneKeyId: 'e', zoneId: 'z' });
    const plain = zoneConfigAtomAad({ zoneId: 'z', zoneKeyId: 'e', keyGen: 3, atomKey: 'k' });
    expect(reordered.equals(plain)).toBe(true);
  });

  it.each([
    ['zoneId', 'other'],
    ['zoneKeyId', 'other'],
    ['keyGen', 2],
    ['atomKey', 'prefix:p2:config:dhcp'],
  ] as const)('produces distinct bytes when %s changes', (field, value) => {
    expect(zoneConfigAtomAad(fields()).equals(zoneConfigAtomAad(fields({ [field]: value })))).toBe(false);
  });

  it('never collides with the device secret form', () => {
    const device = deviceSecretAad({
      zoneId: 'zone-1',
      zoneKeyId: 'enrollment-1',
      deviceId: 'prefix:p1:config:dhcp',
      purpose: 'BMC',
      kind: 'USER',
      keyGen: 1,
    });
    expect(zoneConfigAtomAad(fields()).equals(device)).toBe(false);
    expect(zoneConfigAtomAad(fields()).toString('utf8')).toContain('"purpose":"zone-config-atom"');
    expect(Buffer.isBuffer(zoneConfigAtomAad(fields()))).toBe(true);
  });
});

describe('zoneConfigAtomAad — validation', () => {
  it.each(['zoneId', 'zoneKeyId', 'atomKey'] as const)('rejects empty %s', (field) => {
    expect(() => zoneConfigAtomAad(fields({ [field]: '' }))).toThrow(new RegExp(`zoneConfigAtomAad.${field}`));
  });

  it('rejects a negative keyGen', () => {
    expect(() => zoneConfigAtomAad(fields({ keyGen: -1 }))).toThrow(/keyGen must be a non-negative integer/);
  });

  it.each([undefined, null, Number.NaN, '1'])('rejects a keyGen of %s', (keyGen) => {
    expect(() => zoneConfigAtomAad(withField('keyGen', keyGen))).toThrow(/keyGen must be a non-negative integer/);
  });

  it.each(['zoneId', 'zoneKeyId', 'atomKey'] as const)('rejects a non-string %s', (field) => {
    for (const value of [undefined, null, 7]) {
      expect(() => zoneConfigAtomAad(withField(field, value))).toThrow(new RegExp(`zoneConfigAtomAad.${field}`));
    }
  });

  it('rejects a non-integer keyGen', () => {
    expect(() => zoneConfigAtomAad(fields({ keyGen: 1.5 }))).toThrow(/keyGen must be a non-negative integer/);
  });

  it('accepts keyGen 0', () => {
    expect(zoneConfigAtomAad(fields({ keyGen: 0 })).toString('utf8')).toContain('"key_gen":0');
  });
});
