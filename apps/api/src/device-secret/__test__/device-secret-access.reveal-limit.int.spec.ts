// Proves, against a live database, that parallel reveals by one actor cannot pass the limit together.
import { DeviceSecretKind, DeviceSecretPurpose, createPrismaClientOptions } from '@repo/database';
import { randomUUID } from 'crypto';
import { Buffer } from 'node:buffer';
import { DesignationOperatorPolicy } from 'src/common/authz/operator-policy';
import { ContextService } from 'src/common/context/context.service';
import { PrismaClient } from 'src/prisma/prisma.client';
import { ZoneCryptoRepository } from 'src/zone-crypto/zone-crypto.repository';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeviceSecretAccessService } from '../device-secret-access.service';
import { DeviceSecretAuditService } from '../device-secret-audit.service';
import { DeviceSecretService } from '../device-secret.service';
import { SecretRevealLimitService } from '../secret-reveal-limit.service';
import { revealRedisFake } from './reveal-redis.fake';

const connectionString = process.env.DATABASE_URL;
const DEVICE_COUNT = 12;
const LIMIT = 10;
const HUB_PRIVATE_KEY = Buffer.from('0123456789abcdef0123456789abcdef', 'utf8');

describe.skipIf(!connectionString)('device secret reveal limit (integration, live DB)', () => {
  let prisma: PrismaClient;
  let deviceIds: string[] = [];
  let zoneId: string | undefined;
  let organizationId: string | undefined;
  let userId: string | undefined;
  const actorUserId = `int-reveal-limit-${randomUUID()}`;
  const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn(), verbose: vi.fn() };
  const enqueueSagaJob = vi.fn().mockResolvedValue(undefined);

  function buildService(): DeviceSecretAccessService {
    const contextService = new ContextService(new DesignationOperatorPolicy());
    const zoneCryptoConfig = { privateKey: HUB_PRIVATE_KEY } as never;
    const audit = new DeviceSecretAuditService(prisma, logger as never, contextService);
    const deviceSecretService = new DeviceSecretService(
      prisma,
      zoneCryptoConfig,
      new ZoneCryptoRepository(prisma),
      audit,
      logger as never,
    );
    return new DeviceSecretAccessService(
      deviceSecretService,
      contextService,
      prisma,
      revealRedisFake(new Map()) as never,
      { enqueueSagaJob } as never,
      zoneCryptoConfig,
      audit,
      {} as never,
      { record: vi.fn().mockResolvedValue(undefined) } as never,
      {} as never,
      { hubTabEnabled: () => true } as never,
      new SecretRevealLimitService({ limitDevices: LIMIT, windowMinutes: 10 } as never),
      logger as never,
    );
  }

  beforeAll(async () => {
    const client = new PrismaClient(createPrismaClientOptions({ connectionString: connectionString! }));
    prisma = client;
    const organization = await client.organization.create({
      data: { name: `it-reveal-limit-${randomUUID()}`, tenantType: 'SupplyCustomer' },
    });
    organizationId = organization.id;
    const user = await client.user.create({
      data: { email: `int-reveal-limit-${randomUUID().slice(0, 8)}@example.com` },
    });
    userId = user.id;
    const zone = await client.zone.create({
      data: { name: `z-${randomUUID().slice(0, 8)}`, organizationId: organization.id },
    });
    zoneId = zone.id;
    const enrollment = await client.zoneEnrollment.create({
      data: { zoneId: zone.id, zonePub: Buffer.alloc(32, 7), generation: 1 },
    });
    const devices = await Promise.all(
      Array.from({ length: DEVICE_COUNT }, (_, index) =>
        client.device.create({
          data: {
            name: `it-reveal-limit-${index}-${randomUUID().slice(0, 8)}`,
            zoneId: zone.id,
            supplierId: organization.id,
          },
        }),
      ),
    );
    deviceIds = devices.map((device) => device.id);
    await client.deviceSecret.createMany({
      data: deviceIds.map((deviceId) => ({
        deviceId,
        purpose: DeviceSecretPurpose.BMC,
        kind: DeviceSecretKind.USER,
        version: 1,
        ephPub: Buffer.alloc(32, 1),
        ciphertext: Buffer.alloc(16, 2),
        tag: Buffer.alloc(16, 3),
        zoneId: zone.id,
        zoneKeyId: enrollment.id,
        keyGen: enrollment.generation,
        createdById: user.id,
      })),
    });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.deviceSecretAuditEvent.deleteMany({ where: { actor: actorUserId } });
    if (deviceIds.length > 0) await prisma.device.deleteMany({ where: { id: { in: deviceIds } } });
    if (zoneId) await prisma.zone.deleteMany({ where: { id: zoneId } });
    if (userId) await prisma.user.deleteMany({ where: { id: userId } });
    if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } });
    await prisma.$disconnect();
  });

  it('lets exactly 10 of 12 parallel reveals of 12 devices pass', async () => {
    const service = buildService();

    const results = await Promise.allSettled(
      deviceIds.map((deviceId) =>
        service.requestRevealFor({ userId: actorUserId, email: 'int@example.com' }, deviceId, 'BMC', 1),
      ),
    );

    const rejected = results.filter((result) => result.status === 'rejected');
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(LIMIT);
    expect(rejected).toHaveLength(DEVICE_COUNT - LIMIT);
    for (const result of rejected) expect(result.reason).toMatchObject({ status: 429 });
    const rows = await prisma.deviceSecretAuditEvent.findMany({
      where: { actor: actorUserId, event: 'REVEAL_REQUESTED' },
    });
    expect(rows).toHaveLength(LIMIT);
    expect(enqueueSagaJob).toHaveBeenCalledTimes(LIMIT);
  });
});
