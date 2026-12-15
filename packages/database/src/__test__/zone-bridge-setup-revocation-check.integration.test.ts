import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';
import { extractPgErrorCode, PG_CHECK_VIOLATION } from './test-utils.js';

const connectionString = process.env.DATABASE_URL;

// ZoneBridgeSetup_secrets_revocation_check (migration 20260826000100): revocation is
// all-or-nothing — live rows have all four secrets and no revokedAt; revoked rows the inverse.
describe.skipIf(!connectionString)('ZoneBridgeSetup secrets/revocation CHECK constraint', () => {
  let prisma: PrismaClient;
  const createdOrgIds: string[] = [];

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    for (const orgId of createdOrgIds) {
      // ZoneBridgeSetup rows go with their zone via the FK cascade.
      await prisma.zone.deleteMany({ where: { organizationId: orgId } });
      await prisma.organization.deleteMany({ where: { id: orgId } });
    }
    await prisma.$disconnect();
  });

  const newZone = async (suffix: string) => {
    const org = await prisma.organization.create({
      data: { name: `zbs-check-test-${suffix}-${Date.now()}`, tenantType: 'DemandCustomer' },
    });
    createdOrgIds.push(org.id);
    return prisma.zone.create({ data: { name: `zbs-check-zone-${suffix}`, organizationId: org.id } });
  };

  const liveRow = (zoneId: string) => ({
    zoneId,
    roleId: randomUUID(),
    secretIdEncrypted: 'enc(secret-id)',
    userPasswordEncrypted: 'enc(user-password)',
    ipmiPasswordEncrypted: 'enc(ipmi-password)',
    sshPublicKey: 'ssh-ed25519 AAAAtest\n',
    sshPrivateKeyEncrypted: 'enc(ssh-private-key)',
    keyVersion: 1,
    nomadNodePool: 'brokkr-bridge',
    nomadDatacenter: zoneId,
    legacyZoneSlash: null,
  });

  const expectCheckViolation = async (attempt: Promise<unknown>) => {
    const error = await attempt.then(() => null).catch((e: unknown) => e);
    expect(error, 'expected the write to reject with a check violation').not.toBeNull();
    expect(extractPgErrorCode(error), `unexpected error shape: ${JSON.stringify(error)}`).toBe(PG_CHECK_VIOLATION);
  };

  it('accepts a live row and the full soft-revoke transition', async () => {
    const zone = await newZone('happy');
    await prisma.zoneBridgeSetup.create({ data: liveRow(zone.id) });

    const revoked = await prisma.zoneBridgeSetup.update({
      where: { zoneId: zone.id },
      data: {
        secretIdEncrypted: null,
        userPasswordEncrypted: null,
        ipmiPasswordEncrypted: null,
        sshPrivateKeyEncrypted: null,
        revokedAt: new Date(),
      },
    });
    expect(revoked.revokedAt).toBeInstanceOf(Date);
    expect(revoked.roleId).toBeTruthy();
    expect(revoked.secretIdEncrypted).toBeNull();
    expect(revoked.userPasswordEncrypted).toBeNull();
    expect(revoked.ipmiPasswordEncrypted).toBeNull();
    expect(revoked.sshPrivateKeyEncrypted).toBeNull();
  });

  it('rejects a live-looking row with a null secret (the ambiguous state)', async () => {
    const zone = await newZone('null-secret');
    await expectCheckViolation(
      prisma.zoneBridgeSetup.create({ data: { ...liveRow(zone.id), secretIdEncrypted: null } }),
    );
  });

  it('rejects a partial revocation (some secrets nulled, revokedAt not stamped)', async () => {
    const zone = await newZone('partial');
    await prisma.zoneBridgeSetup.create({ data: liveRow(zone.id) });
    await expectCheckViolation(
      prisma.zoneBridgeSetup.update({
        where: { zoneId: zone.id },
        data: { userPasswordEncrypted: null, sshPrivateKeyEncrypted: null },
      }),
    );
  });

  it('rejects revokedAt stamped while the secrets are still present', async () => {
    const zone = await newZone('stamp-only');
    await prisma.zoneBridgeSetup.create({ data: liveRow(zone.id) });
    await expectCheckViolation(
      prisma.zoneBridgeSetup.update({ where: { zoneId: zone.id }, data: { revokedAt: new Date() } }),
    );
  });

  it('rejects all secrets null without a revokedAt timestamp (total-wipe corruption)', async () => {
    const zone = await newZone('all-null');
    await expectCheckViolation(
      prisma.zoneBridgeSetup.create({
        data: {
          ...liveRow(zone.id),
          secretIdEncrypted: null,
          userPasswordEncrypted: null,
          ipmiPasswordEncrypted: null,
          sshPrivateKeyEncrypted: null,
        },
      }),
    );
  });

  it('rejects revokedAt stamped while only some secrets are null', async () => {
    const zone = await newZone('partial-revoke-with-stamp');
    await prisma.zoneBridgeSetup.create({ data: liveRow(zone.id) });
    await expectCheckViolation(
      prisma.zoneBridgeSetup.update({
        where: { zoneId: zone.id },
        data: { secretIdEncrypted: null, userPasswordEncrypted: null, revokedAt: new Date() },
      }),
    );
  });

  const redisColumns = {
    redisUrlEncrypted: 'enc(redis-url)',
    redisPrefixEncrypted: 'enc(redis-prefix)',
    redisEncryptionKeyEncrypted: 'enc(redis-encryption-key)',
  };
  const nullRedisColumns = {
    redisUrlEncrypted: null,
    redisPrefixEncrypted: null,
    redisEncryptionKeyEncrypted: null,
  };

  it('accepts a live row with a full Redis credential, and a soft-revoke that nulls it with the rest', async () => {
    const zone = await newZone('redis-happy');
    await prisma.zoneBridgeSetup.create({ data: { ...liveRow(zone.id), ...redisColumns } });

    const revoked = await prisma.zoneBridgeSetup.update({
      where: { zoneId: zone.id },
      data: {
        secretIdEncrypted: null,
        userPasswordEncrypted: null,
        ipmiPasswordEncrypted: null,
        sshPrivateKeyEncrypted: null,
        ...nullRedisColumns,
        revokedAt: new Date(),
      },
    });
    expect(revoked.redisUrlEncrypted).toBeNull();
    expect(revoked.redisPrefixEncrypted).toBeNull();
    expect(revoked.redisEncryptionKeyEncrypted).toBeNull();
  });

  it('rejects a half-written Redis credential', async () => {
    const zone = await newZone('redis-partial');
    await expectCheckViolation(
      prisma.zoneBridgeSetup.create({ data: { ...liveRow(zone.id), redisUrlEncrypted: 'enc(redis-url)' } }),
    );
  });

  it('rejects a revoked record that still holds a Redis credential', async () => {
    const zone = await newZone('redis-outlives');
    await prisma.zoneBridgeSetup.create({ data: { ...liveRow(zone.id), ...redisColumns } });
    await expectCheckViolation(
      prisma.zoneBridgeSetup.update({
        where: { zoneId: zone.id },
        data: {
          secretIdEncrypted: null,
          userPasswordEncrypted: null,
          ipmiPasswordEncrypted: null,
          sshPrivateKeyEncrypted: null,
          revokedAt: new Date(),
        },
      }),
    );
  });
});
