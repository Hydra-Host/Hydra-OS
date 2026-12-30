import { DeviceSecretPurpose } from '@repo/database/enums';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { contract } from '../../contract';
import {
  DeviceSecretAuditEventSchema,
  DeviceSecretKindSchema,
  DeviceSecretRevealStatusResponseSchema,
  DeviceSecretVersionParamsSchema,
  deviceSecretWriteBodySchema,
  DeviceSecretWriteRequestSchema,
  refineDeviceSecretMaterial,
  refineZoneSecretMaterial,
  StoredDeviceSecretPurposeSchema,
  ZoneSecretPurposeSchema,
} from '../device-secrets';

const DEVICE_ID = '00000000-0000-0000-0000-0000000000aa';

describe('persisted device-secret purposes', () => {
  it.each(['BMC', 'CONSOLE'])('accepts %s for writes and reveals', (purpose) => {
    expect(
      DeviceSecretWriteRequestSchema.safeParse({ purpose, kind: 'USER', secret: { user: 'root', pass: 'calvin' } })
        .success,
    ).toBe(true);
    expect(DeviceSecretVersionParamsSchema.safeParse({ deviceId: DEVICE_ID, purpose, version: '1' }).success).toBe(
      true,
    );
  });

  it.each(['BROKKR_LIVE', 'DEPLOYMENT_OS'])('rejects the token purpose %s for writes and reveals', (purpose) => {
    expect(DeviceSecretWriteRequestSchema.safeParse({ purpose, kind: 'TOKEN', secret: {} }).success).toBe(false);
    expect(DeviceSecretVersionParamsSchema.safeParse({ deviceId: DEVICE_ID, purpose, version: '1' }).success).toBe(
      false,
    );
  });

  it('rejects BIOS on the hub routes, since no zone controller atom carries it', () => {
    expect(
      DeviceSecretWriteRequestSchema.safeParse({ purpose: 'BIOS', kind: 'TOKEN', secret: { token: 'setup-pw' } })
        .success,
    ).toBe(false);
    expect(
      DeviceSecretVersionParamsSchema.safeParse({ deviceId: DEVICE_ID, purpose: 'BIOS', version: '1' }).success,
    ).toBe(false);
  });

  it('keeps the material rule on every body the factory builds, extra fields included', () => {
    const Body = deviceSecretWriteBodySchema(StoredDeviceSecretPurposeSchema, {
      actor: z.object({ userId: z.string() }),
    });

    expect(Body.safeParse({ purpose: 'SNMP', kind: 'USER', secret: {}, actor: { userId: 'u' } }).success).toBe(false);
    expect(
      Body.safeParse({ purpose: 'SNMP', kind: 'SNMP_V2C', secret: { community: 'c' }, actor: { userId: 'u' } }).success,
    ).toBe(true);
  });

  it('applies the shared material rules to the hub write route', () => {
    expect(
      DeviceSecretWriteRequestSchema.safeParse({ purpose: 'BMC', kind: 'SNMP_V2C', secret: { community: 'c' } })
        .success,
    ).toBe(false);
    expect(DeviceSecretWriteRequestSchema.safeParse({ purpose: 'BMC', kind: 'USER', secret: {} }).success).toBe(false);
  });

  it('keeps token purposes in audit events', () => {
    expect(DeviceSecretAuditEventSchema.shape.purpose.safeParse('BROKKR_LIVE').success).toBe(true);
  });
});

describe('DeviceSecretRevealStatusResponseSchema', () => {
  it('accepts the pending variant with null secret', () => {
    expect(DeviceSecretRevealStatusResponseSchema.safeParse({ status: 'pending', secret: null }).success).toBe(true);
  });

  it('accepts the ready variant with a non-null secret', () => {
    expect(
      DeviceSecretRevealStatusResponseSchema.safeParse({ status: 'ready', secret: { token: 'abc' } }).success,
    ).toBe(true);
  });

  it('accepts the unavailable variant with null secret', () => {
    expect(DeviceSecretRevealStatusResponseSchema.safeParse({ status: 'unavailable', secret: null }).success).toBe(
      true,
    );
  });

  it('rejects ready with a null secret', () => {
    expect(DeviceSecretRevealStatusResponseSchema.safeParse({ status: 'ready', secret: null }).success).toBe(false);
  });

  it('rejects pending with a non-null secret', () => {
    expect(
      DeviceSecretRevealStatusResponseSchema.safeParse({ status: 'pending', secret: { token: 'x' } }).success,
    ).toBe(false);
  });

  it('rejects unavailable with a non-null secret', () => {
    expect(
      DeviceSecretRevealStatusResponseSchema.safeParse({ status: 'unavailable', secret: { token: 'x' } }).success,
    ).toBe(false);
  });

  it('rejects an unknown status', () => {
    expect(DeviceSecretRevealStatusResponseSchema.safeParse({ status: 'expired', secret: null }).success).toBe(false);
  });

  it('rejects a ready secret with non-string values', () => {
    expect(DeviceSecretRevealStatusResponseSchema.safeParse({ status: 'ready', secret: { token: 42 } }).success).toBe(
      false,
    );
  });
});

describe('refineDeviceSecretMaterial', () => {
  const StoredWriteSchema = z
    .object({ purpose: StoredDeviceSecretPurposeSchema, kind: DeviceSecretKindSchema, secret: z.record(z.string()) })
    .superRefine(refineDeviceSecretMaterial);
  const issuePaths = (body: unknown) => {
    const result = StoredWriteSchema.safeParse(body);
    return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
  };
  const V3 = { user: 'snmpv3user', authProtocol: 'SHA256', authPass: 'auth-pass-1' };

  it.each([
    [
      'BMC_DEFAULT with any USER material',
      { purpose: 'BMC_DEFAULT', kind: 'USER', secret: { user: 'a', pass: 'b', x: 'c' } },
    ],
    ['exact BMC/USER', { purpose: 'BMC', kind: 'USER', secret: { user: 'root', pass: 'calvin' } }],
    ['SNMP v2c', { purpose: 'SNMP', kind: 'SNMP_V2C', secret: { community: 'public' } }],
    ['a BIOS password as a token', { purpose: 'BIOS', kind: 'TOKEN', secret: { token: 'setup-pw' } }],
    ['SNMP v3 authNoPriv', { purpose: 'SNMP', kind: 'SNMP_V3', secret: V3 }],
    [
      'SNMP v3 authPriv',
      { purpose: 'SNMP', kind: 'SNMP_V3', secret: { ...V3, privProtocol: 'AES128', privPass: 'priv-pass-1' } },
    ],
  ])('accepts %s', (_label, body) => {
    expect(issuePaths(body)).toEqual([]);
  });

  it.each([
    ['SNMP with kind USER', { purpose: 'SNMP', kind: 'USER', secret: {} }, 'kind'],
    ['BMC with an SNMP kind', { purpose: 'BMC', kind: 'SNMP_V2C', secret: { community: 'c' } }, 'kind'],
    [
      'BMC/USER with an extra key',
      { purpose: 'BMC', kind: 'USER', secret: { user: 'a', pass: 'b', x: 'c' } },
      'secret',
    ],
    ['BIOS with kind USER', { purpose: 'BIOS', kind: 'USER', secret: { user: 'a', pass: 'b' } }, 'kind'],
    ['BIOS with an empty password', { purpose: 'BIOS', kind: 'TOKEN', secret: { token: '' } }, 'secret.token'],
    ['BIOS with a username beside the password', { purpose: 'BIOS', kind: 'TOKEN', secret: { token: 'p', user: 'a' } }, 'secret'],
    ['BMC/USER with an empty pass', { purpose: 'BMC', kind: 'USER', secret: { user: 'a', pass: '' } }, 'secret.pass'],
    [
      'v2c with a 256-character community',
      { purpose: 'SNMP', kind: 'SNMP_V2C', secret: { community: 'c'.repeat(256) } },
      'secret.community',
    ],
    [
      'v3 with a 7-character authPass',
      { purpose: 'SNMP', kind: 'SNMP_V3', secret: { ...V3, authPass: 'seven77' } },
      'secret.authPass',
    ],
    [
      'v3 with privProtocol but no privPass',
      { purpose: 'SNMP', kind: 'SNMP_V3', secret: { ...V3, privProtocol: 'AES256' } },
      'secret',
    ],
    [
      'v3 with a 33-character user',
      { purpose: 'SNMP', kind: 'SNMP_V3', secret: { ...V3, user: 'u'.repeat(33) } },
      'secret.user',
    ],
    [
      'v2c with a community that carries an expansion marker',
      { purpose: 'SNMP', kind: 'SNMP_V2C', secret: { community: 'a@{b}' } },
      'secret.community',
    ],
    [
      'v3 with a user that carries a secret reference marker',
      { purpose: 'SNMP', kind: 'SNMP_V3', secret: { ...V3, user: 'a@{b:c}' } },
      'secret.user',
    ],
  ])('rejects %s on %s', (_label, body, path) => {
    expect(issuePaths(body)).toEqual([path]);
  });

  it.each([
    [
      'v2c with an empty community (1.14.2 parity: rejected on secret.community)',
      { purpose: 'SNMP', kind: 'SNMP_V2C', secret: { community: '' } },
      ['secret.community'],
    ],
    [
      'v2c with an extra key (1.14.2 parity: rejected on secret)',
      { purpose: 'SNMP', kind: 'SNMP_V2C', secret: { community: 'c', version: '2c' } },
      ['secret'],
    ],
    [
      'v3 with privPass but no privProtocol (1.14.2 parity: rejected on secret)',
      { purpose: 'SNMP', kind: 'SNMP_V3', secret: { ...V3, privPass: 'priv-pass-1' } },
      ['secret'],
    ],
    [
      'v3 with an unknown authProtocol (enforced but untested in 1.14.2: rejected on secret.authProtocol)',
      { purpose: 'SNMP', kind: 'SNMP_V3', secret: { ...V3, authProtocol: 'SHA1' } },
      ['secret.authProtocol'],
    ],
    [
      'MGMT_ADMIN with SNMP_V2C (1.14.2 parity: rejected on kind)',
      { purpose: 'MGMT_ADMIN', kind: 'SNMP_V2C', secret: { community: 'c' } },
      ['kind'],
    ],
  ])('rejects %s', (_label, body, paths) => {
    expect(issuePaths(body)).toEqual(paths);
  });

  it('stores every Prisma purpose except the token-atom ones', () => {
    expect([...StoredDeviceSecretPurposeSchema.options, 'BROKKR_LIVE', 'DEPLOYMENT_OS'].sort()).toEqual(
      Object.values(DeviceSecretPurpose).sort(),
    );
  });
});

describe('refineZoneSecretMaterial', () => {
  const ZoneWriteSchema = z
    .object({ purpose: ZoneSecretPurposeSchema, secret: z.record(z.string()) })
    .superRefine(refineZoneSecretMaterial);
  const issuePaths = (body: unknown) => {
    const result = ZoneWriteSchema.safeParse(body);
    return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
  };

  it.each([
    ['SNMP_DEFAULT', { community: 'zbx' }],
    ['NETRIS_CREDENTIALS', { address: '10.0.0.1', username: 'netris', password: 'p' }],
    ['THANOS_CREDENTIALS', { url: 'https://thanos.test', username: 'z', password: 'p', note: 'extra keys pass' }],
    [
      'REDISCLOUD_ZONE_ACL',
      { redis_url: 'rediss://zone-acl:p@db.example.com:6380', prefix: 'zone-1', encryption_key: 'k' },
    ],
  ])('accepts %s with the keys its consumer reads', (purpose, secret) => {
    expect(issuePaths({ purpose, secret })).toEqual([]);
  });

  it.each([
    ['SNMP_DEFAULT with no community', { purpose: 'SNMP_DEFAULT', secret: {} }, 'secret.community'],
    ['SNMP_DEFAULT with a secret-reference community', { purpose: 'SNMP_DEFAULT', secret: { community: 'a@{b}' } }, 'secret.community'],
    ['SNMP_DEFAULT with a store-marked community', { purpose: 'SNMP_DEFAULT', secret: { community: 'a@{b:c}' } }, 'secret.community'],
    [
      'SNMP_DEFAULT with device-style fields',
      { purpose: 'SNMP_DEFAULT', secret: { user: 'a', pass: 'b' } },
      'secret.community',
    ],
    [
      'NETRIS_CREDENTIALS with an empty password',
      { purpose: 'NETRIS_CREDENTIALS', secret: { address: 'a', username: 'u', password: '' } },
      'secret.password',
    ],
    [
      'REDISCLOUD_ZONE_ACL with no prefix',
      { purpose: 'REDISCLOUD_ZONE_ACL', secret: { redis_url: 'rediss://u:p@h:1', encryption_key: 'k' } },
      'secret.prefix',
    ],
    [
      'THANOS_CREDENTIALS with no url',
      { purpose: 'THANOS_CREDENTIALS', secret: { username: 'u', password: 'p' } },
      'secret.url',
    ],
  ])('rejects %s', (_label, body, path) => {
    expect(issuePaths(body)).toEqual([path]);
  });

  // the zone controller serves zone snmp defaults by kind, so a v2c body stored as SNMP_V3 would reach telegraf as a broken v3 user
  describe('zone snmp defaults', () => {
    const KindedZoneWriteSchema = z
      .object({ purpose: ZoneSecretPurposeSchema, kind: DeviceSecretKindSchema, secret: z.record(z.string()) })
      .superRefine(refineZoneSecretMaterial);
    const kindedIssuePaths = (body: unknown) => {
      const result = KindedZoneWriteSchema.safeParse(body);
      return result.success ? [] : result.error.issues.map((issue) => issue.path.join('.'));
    };
    const V3 = { user: 'mon', authProtocol: 'SHA', authPass: 'authpass1' };
    const V2C = { community: 'public' };

    it.each([
      ['SNMP_PDU', 'SNMP_V3', V3],
      ['SNMP_SWITCH', 'SNMP_V2C', V2C],
    ])('accepts %s stored as %s with that kind’s shape', (purpose, kind, secret) => {
      expect(kindedIssuePaths({ purpose, kind, secret })).toEqual([]);
    });

    it.each([
      ['a v2c community stored as SNMP_V3', { purpose: 'SNMP_PDU', kind: 'SNMP_V3', secret: V2C }],
      ['a v3 user stored as SNMP_V2C', { purpose: 'SNMP_SWITCH', kind: 'SNMP_V2C', secret: V3 }],
    ])('rejects %s', (_label, body) => {
      expect(kindedIssuePaths(body)).not.toEqual([]);
      expect(kindedIssuePaths(body).every((path) => path.startsWith('secret'))).toBe(true);
    });

    it('rejects a non-snmp kind on the kind field', () => {
      expect(kindedIssuePaths({ purpose: 'SNMP_PDU', kind: 'USER', secret: V2C })).toEqual(['kind']);
    });

    it('leaves the non-SNMP-role purposes kind-free, since the dcc stores them as USER', () => {
      expect(kindedIssuePaths({ purpose: 'SNMP_DEFAULT', kind: 'USER', secret: { community: 'zbx' } })).toEqual([]);
    });
  });
});

describe('hub device-secret reveal version bounds', () => {
  const revealParams = (version: string) =>
    contract.requestDeviceSecretReveal.pathParams.safeParse({ deviceId: DEVICE_ID, purpose: 'BMC', version });

  it.each(['2147483648', '99999999999999999999'])(
    'rejects version %s past the int4 column before it reaches the database',
    (version) => {
      expect(revealParams(version).success).toBe(false);
    },
  );

  it('accepts the largest version the int4 column holds', () => {
    const result = revealParams('2147483647');
    expect(result.success).toBe(true);
    if (result.success) expect(result.data.version).toBe(2147483647);
  });
});
