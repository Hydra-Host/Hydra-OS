import { INestApplicationContext, Logger } from '@nestjs/common';
import { isSandbox } from '@repo/utils';
import { PrismaClient } from '../../prisma/prisma.client';
import { sha256Hex } from '../../zones/zone-redis-acl.util';
import { operatorOrgId as readOperatorOrgId } from './operator-env';
import { sandboxAccounts } from './seed-sandbox';

const DEFAULT_OPERATOR_ORG_ID = '00000000-0000-0000-0000-000000000000';
const TOKEN_TTL_DAYS = 30;

export const SANDBOX_ZONE_ID = '5a0db0c5-0000-4000-8000-000000000001';
export const SANDBOX_ZONE_NAME = 'sandbox-zone';

/** The slot 0 planes of the local sim fleet: a device host that attaches to the instance uses these two subnets. */
export const SANDBOX_ZONE_IPAM = {
  managementPrefixId: '5a0db0c5-0000-4000-8000-0000000000a1',
  managementCidr: '192.168.105.0/24',
  dataPrefixId: '5a0db0c5-0000-4000-8000-0000000000a2',
  dataCidr: '192.168.200.0/24',
  gatewayIpId: '5a0db0c5-0000-4000-8000-0000000000a3',
  gatewayAddress: '192.168.200.1',
  gatewayId: '5a0db0c5-0000-4000-8000-0000000000a4',
  poolId: '5a0db0c5-0000-4000-8000-0000000000a5',
  poolStart: '192.168.200.100',
  poolEnd: '192.168.200.200',
} as const;

/** Seeds one zone with a known registration token and Redis credential, so a zone controller outside the instance can enroll with no sign-in; a no-op unless the sandbox env carries both values. */
export async function seedSandboxZone(
  app: INestApplicationContext,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (!isSandbox(env)) return;
  const token = env.SANDBOX_ZONE_REGISTRATION_TOKEN;
  const redisPassword = env.SANDBOX_ZONE_REDIS_PASSWORD;
  if (!token && !redisPassword) return;
  if (!token || !redisPassword) {
    throw new Error(
      '[bootstrap] sandbox zone seed requires SANDBOX_ZONE_REGISTRATION_TOKEN and SANDBOX_ZONE_REDIS_PASSWORD together',
    );
  }
  const logger = new Logger('SandboxZoneSeed');
  const prisma = app.get(PrismaClient);
  const operatorOrgId = readOperatorOrgId(env) ?? DEFAULT_OPERATOR_ORG_ID;

  const [ownerAccount] = sandboxAccounts(operatorOrgId);
  const owner = await prisma.user.findUnique({ where: { email: ownerAccount.email }, select: { id: true } });
  if (!owner) throw new Error('[bootstrap] sandbox zone seed runs after the sandbox seed: the Owner is missing');

  await prisma.zone.upsert({
    where: { id: SANDBOX_ZONE_ID },
    update: {},
    create: {
      id: SANDBOX_ZONE_ID,
      name: SANDBOX_ZONE_NAME,
      uuidSuffix: SANDBOX_ZONE_ID.slice(-5),
      organizationId: operatorOrgId,
    },
  });

  // ZoneRedisAclService applies this row to Redis in its bootstrap reconcile, which runs after the boot seeds.
  const passwordHash = sha256Hex(redisPassword);
  await prisma.zoneRedisCredential.upsert({
    where: { zoneId: SANDBOX_ZONE_ID },
    create: { zoneId: SANDBOX_ZONE_ID, passwordHash },
    update: { passwordHash },
  });

  const tokenHash = sha256Hex(token);
  // Each allocation derives a new token, so the unused token of an older allocation must not stay valid.
  // Only token rows of the seeded Owner are swept: a token that another account minted is kept.
  await prisma.zoneRegistrationToken.updateMany({
    where: {
      zoneId: SANDBOX_ZONE_ID,
      createdById: owner.id,
      consumedAt: null,
      tokenHash: { not: tokenHash },
      expiresAt: { gt: new Date() },
    },
    data: { expiresAt: new Date() },
  });
  const existing = await prisma.zoneRegistrationToken.findUnique({ where: { tokenHash }, select: { id: true } });
  if (!existing) {
    await prisma.zoneRegistrationToken.create({
      data: {
        tokenHash,
        zoneId: SANDBOX_ZONE_ID,
        expiresAt: new Date(Date.now() + TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000),
        createdById: owner.id,
      },
    });
  }
  logger.log(`sandbox zone ${SANDBOX_ZONE_NAME} (${SANDBOX_ZONE_ID}) is in place with its registration token`);
  await seedSandboxZoneIpam(prisma, operatorOrgId, logger);
}

/** Writes the management prefix and the provisioning prefix with its gateway and DHCP pool, once; the DHCP reconcile cron of the hub publishes them to the zone controller. */
async function seedSandboxZoneIpam(prisma: PrismaClient, organizationId: string, logger: Logger): Promise<void> {
  const ipam = SANDBOX_ZONE_IPAM;
  const seeded = await prisma.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "Prefix" WHERE id = ${ipam.dataPrefixId}`;
  if (seeded.length > 0) return;
  const taken = await prisma.$queryRaw<Array<{ what: string }>>`
    SELECT 'prefix' AS what FROM "Prefix"
    WHERE "organizationId" = ${organizationId} AND "deletedAt" IS NULL
      AND prefix IN (${ipam.managementCidr}::cidr, ${ipam.dataCidr}::cidr)
    UNION ALL
    SELECT 'address' AS what FROM "IpAddress"
    WHERE "organizationId" = ${organizationId} AND "deletedAt" IS NULL
      AND host(address) = ${ipam.gatewayAddress}`;
  if (taken.length > 0) {
    logger.warn('sandbox zone prefixes are not seeded: the operator organization already holds one of the subnets');
    return;
  }
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`
      INSERT INTO "Prefix" (id, prefix, status, role, "organizationId", "zoneId", description, "createdAt", "updatedAt")
      VALUES (${ipam.managementPrefixId}, ${ipam.managementCidr}::cidr, 'ACTIVE'::"PrefixStatus", 'MANAGEMENT'::"IpamRole",
        ${organizationId}, ${SANDBOX_ZONE_ID}, 'sandbox zone: virtual BMC plane', now(), now())`;
    await tx.$executeRaw`
      INSERT INTO "Prefix" (id, prefix, status, role, "organizationId", "zoneId", "dhcpMode", description, "createdAt", "updatedAt")
      VALUES (${ipam.dataPrefixId}, ${ipam.dataCidr}::cidr, 'ACTIVE'::"PrefixStatus", 'PRIMARY'::"IpamRole",
        ${organizationId}, ${SANDBOX_ZONE_ID}, 'AUTHORITATIVE'::"DhcpMode", 'sandbox zone: provisioning plane', now(), now())`;
    await tx.ipAddress.create({
      data: { id: ipam.gatewayIpId, address: ipam.gatewayAddress, organizationId },
    });
    await tx.gateway.create({
      data: { id: ipam.gatewayId, prefixId: ipam.dataPrefixId, gatewayIpId: ipam.gatewayIpId },
    });
    await tx.ipRange.create({
      data: {
        id: ipam.poolId,
        start: ipam.poolStart,
        end: ipam.poolEnd,
        purpose: 'sandbox zone DHCP pool',
        organizationId,
        prefixId: ipam.dataPrefixId,
        zoneId: SANDBOX_ZONE_ID,
      },
    });
  });
  logger.log(`sandbox zone prefixes ${ipam.managementCidr} and ${ipam.dataCidr} are in place`);
}
