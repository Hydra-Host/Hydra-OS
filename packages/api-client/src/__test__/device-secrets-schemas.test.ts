import { describe, expect, it } from 'vitest';
import { SnmpV2cSecretSchema, SnmpV3SecretSchema, ZoneSnmpCredentialsRequestSchema } from '../schemas/device-secrets';

const V3 = {
  user: 'brokkr',
  authProtocol: 'SHA256',
  authPass: 'auth-pass',
  privProtocol: 'AES128',
  privPass: 'priv-pass',
};

describe('SnmpV3SecretSchema', () => {
  it('accepts authPriv and authNoPriv secrets', () => {
    expect(SnmpV3SecretSchema.safeParse(V3).success).toBe(true);
    expect(SnmpV3SecretSchema.safeParse({ user: 'brokkr', authProtocol: 'SHA', authPass: 'auth-pass' }).success).toBe(
      true,
    );
  });

  it.each([
    ['a privacy protocol without its passphrase', { privPass: undefined }],
    ['a privacy passphrase without its protocol', { privProtocol: undefined }],
  ])('rejects %s, which no device could poll with', (_label, overrides) => {
    expect(SnmpV3SecretSchema.safeParse({ ...V3, ...overrides }).success).toBe(false);
  });

  it.each([
    ['user', 32],
    ['authPass', 256],
    ['privPass', 256],
  ])('caps %s at %i characters', (field, max) => {
    expect(SnmpV3SecretSchema.safeParse({ ...V3, [field]: 'x'.repeat(max) }).success).toBe(true);
    expect(SnmpV3SecretSchema.safeParse({ ...V3, [field]: 'x'.repeat(max + 1) }).success).toBe(false);
  });

  it.each(['authPass', 'privPass'])('holds %s to the RFC 3414 minimum of 8 characters', (field) => {
    expect(SnmpV3SecretSchema.safeParse({ ...V3, [field]: 'x'.repeat(8) }).success).toBe(true);
    expect(SnmpV3SecretSchema.safeParse({ ...V3, [field]: 'x'.repeat(7) }).success).toBe(false);
  });

  it('rejects unknown keys so a v2c community cannot ride along in a v3 secret', () => {
    expect(SnmpV3SecretSchema.safeParse({ ...V3, community: 'public' }).success).toBe(false);
  });
});

describe('SNMP identities the monitoring config cannot carry', () => {
  it.each(['a@{store:secret}', '@{x}'])('rejects %j as a v3 user', (user) => {
    const result = SnmpV3SecretSchema.safeParse({ ...V3, user });
    expect(result.error?.issues).toMatchObject([{ path: ['user'], message: 'must not contain @{' }]);
  });

  it.each(['a@{store:secret}', '@{x}'])('rejects %j as a v2c community', (community) => {
    const result = SnmpV2cSecretSchema.safeParse({ community });
    expect(result.error?.issues).toMatchObject([{ path: ['community'], message: 'must not contain @{' }]);
  });

  it.each(['${VAULT_TOKEN}', 'Pa$$w0rd', 'pa$sword'])('accepts %j, which the renderer escapes', (value) => {
    expect(SnmpV3SecretSchema.safeParse({ ...V3, user: value }).success).toBe(true);
    expect(SnmpV2cSecretSchema.safeParse({ community: value }).success).toBe(true);
  });

  it('rejects such a community in a zone-wide default', () => {
    expect(
      ZoneSnmpCredentialsRequestSchema.safeParse({
        roles: ['PDU'],
        credentials: { kind: 'SNMP_V2C', secret: { community: 'a@{b}' } },
      }).success,
    ).toBe(false);
  });
});

describe('SnmpV2cSecretSchema', () => {
  it('caps the community at 255 characters and rejects unknown keys', () => {
    expect(SnmpV2cSecretSchema.safeParse({ community: 'x'.repeat(255) }).success).toBe(true);
    expect(SnmpV2cSecretSchema.safeParse({ community: 'x'.repeat(256) }).success).toBe(false);
    expect(SnmpV2cSecretSchema.safeParse({ community: 'public', user: 'brokkr' }).success).toBe(false);
  });
});

describe('ZoneSnmpCredentialsRequestSchema', () => {
  const credentials = { kind: 'SNMP_V3', secret: V3 };

  it('accepts the snmp-polled roles', () => {
    expect(
      ZoneSnmpCredentialsRequestSchema.safeParse({ roles: ['PDU', 'Switch', 'NetworkSwitch'], credentials }).success,
    ).toBe(true);
  });

  it.each([
    ['no roles', []],
    ['a role with no snmp profile', ['Router']],
  ])('rejects %s, which would write to nothing the zone polls', (_label, roles) => {
    expect(ZoneSnmpCredentialsRequestSchema.safeParse({ roles, credentials }).success).toBe(false);
  });

  it('rejects a secret whose shape does not match its kind', () => {
    expect(
      ZoneSnmpCredentialsRequestSchema.safeParse({ roles: ['PDU'], credentials: { kind: 'SNMP_V2C', secret: V3 } })
        .success,
    ).toBe(false);
  });
});
