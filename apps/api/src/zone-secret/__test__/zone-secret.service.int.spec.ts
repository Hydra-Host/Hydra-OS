// Live-DB proof of zone-secret versioning: the advisory lock serialises writes and racing ifAbsent writes converge.
// Needs DATABASE_URL at a migrated database; skipped otherwise.
import { derivePublicKey, deviceSecretAad, open } from '@repo/crypto';
import {
  DeviceSecretAuditEventType,
  DeviceSecretKind,
  ZoneSecretPurpose,
  createPrismaClientOptions,
} from '@repo/database';
import { randomBytes, randomUUID } from 'node:crypto';
import { DeviceSecretAuditService } from 'src/device-secret/device-secret-audit.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZoneCryptoRepository } from 'src/zone-crypto/zone-crypto.repository';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { zoneSecretAadDeviceId } from '../zone-secret-aad';
import { ZoneSecretService } from '../zone-secret.service';

const connectionString = process.env.DATABASE_URL;

describe.skipIf(!connectionString)('ZoneSecretService (integration, live DB)', () => {
  const hubPriv = randomBytes(32);
  const zonePriv = randomBytes(32);
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  let prisma: PrismaClient;
  let service: ZoneSecretService;
  let zoneId: string;
  let actor: { userId: string; email: string; apiKeyId: string };

  beforeAll(async () => {
    prisma = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    const organization = await prisma.organization.create({
      data: { name: `it-zone-secret-${randomUUID()}`, tenantType: 'SupplyCustomer' },
    });
    zoneId = (
      await prisma.zone.create({ data: { name: `z-${randomUUID().slice(0, 8)}`, organizationId: organization.id } })
    ).id;
    await prisma.zoneEnrollment.create({ data: { zoneId, zonePub: derivePublicKey(zonePriv) } });
    const user = await prisma.user.create({
      data: { email: `it-zone-secret-${randomUUID().slice(0, 8)}@example.com` },
    });
    actor = { userId: user.id, email: user.email, apiKeyId: 'it-key' };
    service = new ZoneSecretService(
      prisma,
      { privateKey: hubPriv } as never,
      new ZoneCryptoRepository(prisma),
      new DeviceSecretAuditService(prisma, logger as never, { requestFields: vi.fn().mockReturnValue({}) } as never),
      {} as never,
      {} as never,
      logger as never,
      {} as never,
    );
  });

  afterAll(async () => {
    await prisma.deviceSecretAuditEvent.deleteMany({ where: { zoneId } });
    await prisma.zone.deleteMany({ where: { id: zoneId } });
    await prisma.user.deleteMany({ where: { id: actor.userId } });
    await prisma.$disconnect();
  });

  it('gives two concurrent writes contiguous versions', async () => {
    const write = () =>
      service.writeFor(actor, zoneId, {
        purpose: ZoneSecretPurpose.THANOS_CREDENTIALS,
        kind: DeviceSecretKind.USER,
        secret: { url: 'https://thanos.test', username: 'z', password: 'p' },
        ifAbsent: false,
      });

    const results = await Promise.all([write(), write()]);

    expect(results.map((result) => result.version.version).sort()).toEqual([1, 2]);
    expect(results.every((result) => result.created)).toBe(true);
  });

  it('lets exactly one of two racing ifAbsent writes create the secret', async () => {
    const getOrCreate = (community: string) =>
      service.writeFor(actor, zoneId, {
        purpose: ZoneSecretPurpose.SNMP_DEFAULT,
        kind: DeviceSecretKind.USER,
        secret: { community },
        ifAbsent: true,
      });

    const results = await Promise.all([getOrCreate('first'), getOrCreate('second')]);

    expect(results.map((result) => result.created).sort()).toEqual([false, true]);
    expect(new Set(results.map((result) => result.version.version))).toEqual(new Set([1]));
    expect(await prisma.zoneSecret.count({ where: { zoneId, purpose: ZoneSecretPurpose.SNMP_DEFAULT } })).toBe(1);
  });

  it('seals to the zone key under the zone AAD and audits a zone-scoped WRITE as the actor', async () => {
    await service.writeFor(actor, zoneId, {
      purpose: ZoneSecretPurpose.NETRIS_CREDENTIALS,
      kind: DeviceSecretKind.USER,
      secret: { address: '10.0.0.1', username: 'netris', password: 'n3tris' },
      ifAbsent: false,
    });
    const row = await prisma.zoneSecret.findFirstOrThrow({
      where: { zoneId, purpose: ZoneSecretPurpose.NETRIS_CREDENTIALS },
    });
    const enrollment = await prisma.zoneEnrollment.findUniqueOrThrow({ where: { zoneId } });

    const plaintext = open(
      zonePriv,
      derivePublicKey(hubPriv),
      Buffer.from(row.ephPub),
      Buffer.from(row.ciphertext),
      Buffer.from(row.tag),
      deviceSecretAad({
        zoneId,
        zoneKeyId: enrollment.id,
        deviceId: zoneSecretAadDeviceId(zoneId),
        purpose: row.purpose,
        kind: row.kind,
        keyGen: row.keyGen,
      }),
    );
    const audit = await prisma.deviceSecretAuditEvent.findFirstOrThrow({
      where: { zoneId, zoneSecretPurpose: ZoneSecretPurpose.NETRIS_CREDENTIALS },
    });

    expect(JSON.parse(plaintext.toString('utf8'))).toEqual({
      address: '10.0.0.1',
      username: 'netris',
      password: 'n3tris',
    });
    expect(audit).toMatchObject({
      deviceId: null,
      purpose: null,
      event: DeviceSecretAuditEventType.WRITE,
      actor: actor.userId,
      payload: { keyGen: 1, apiKeyId: 'it-key' },
    });
  });

  it('rejects an audit row carrying both a device and a zone purpose', async () => {
    await expect(
      prisma.deviceSecretAuditEvent.create({
        data: {
          zoneId,
          event: DeviceSecretAuditEventType.WRITE,
          purpose: 'BMC',
          zoneSecretPurpose: ZoneSecretPurpose.SNMP_DEFAULT,
          actorType: 'SYSTEM',
        },
      }),
    ).rejects.toThrow(/DeviceSecretAuditEvent_single_purpose/);
  });

  it('invalidates each stale row exactly once under a burst of lists after a re-key', async () => {
    const stale = await prisma.zoneSecret.count({ where: { zoneId, invalidatedAt: null } });
    await prisma.zoneEnrollment.update({ where: { zoneId }, data: { generation: { increment: 1 } } });

    const lists = await Promise.all(Array.from({ length: 5 }, () => service.listVersionsFor(zoneId)));
    const invalidations = await prisma.deviceSecretAuditEvent.count({
      where: { zoneId, event: DeviceSecretAuditEventType.INVALIDATED },
    });

    expect(stale).toBeGreaterThan(0);
    expect(invalidations).toBe(stale);
    expect(lists.at(-1)?.every((version) => version.invalidatedAt !== null)).toBe(true);
  });
});
