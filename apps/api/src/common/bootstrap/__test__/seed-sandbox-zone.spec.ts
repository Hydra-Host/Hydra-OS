// Proves the sandbox zone seed writes one zone, its Redis credential hash and its registration token hash, and only when the sandbox env carries both values.
// Setup: a Prisma double that records each call; no Redis, because the ACL reconcile of the hub applies the credential row.
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrismaClient } from '../../../prisma/prisma.client';
import { SANDBOX_ZONE_ID, SANDBOX_ZONE_IPAM, SANDBOX_ZONE_NAME, seedSandboxZone } from '../seed-sandbox-zone';

const OPERATOR_ORG_ID = '11111111-1111-1111-1111-111111111111';
const TOKEN = 'a'.repeat(64);
const REDIS_PASSWORD = 'b'.repeat(64);
const DAY_MS = 24 * 60 * 60 * 1000;

const sha256Hex = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

function makeApp(
  options: { owner?: boolean; existingToken?: boolean; seededPrefix?: boolean; takenSubnet?: boolean } = {},
) {
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    ipAddress: { create: vi.fn().mockResolvedValue({}) },
    gateway: { create: vi.fn().mockResolvedValue({}) },
    ipRange: { create: vi.fn().mockResolvedValue({}) },
  };
  const prisma = {
    tx,
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce(options.seededPrefix ? [{ id: SANDBOX_ZONE_IPAM.dataPrefixId }] : [])
      .mockResolvedValueOnce(options.takenSubnet ? [{ what: 'prefix' }] : []),
    $transaction: vi.fn((run: (client: typeof tx) => Promise<void>) => run(tx)),
    user: { findUnique: vi.fn().mockResolvedValue(options.owner === false ? null : { id: 'user-owner' }) },
    zone: { upsert: vi.fn().mockResolvedValue({}) },
    zoneRedisCredential: { upsert: vi.fn().mockResolvedValue({}) },
    zoneRegistrationToken: {
      findUnique: vi.fn().mockResolvedValue(options.existingToken ? { id: 'token-1' } : null),
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
  const get = vi.fn((token) => {
    if (token === PrismaClient) return prisma;
    throw new Error(`Unexpected token ${String(token)}`);
  });
  return { app: { get } as never, prisma };
}

const zoneEnv = {
  BROKKR_SANDBOX: 'true',
  HYDRAOS_OPERATOR_ORG_ID: OPERATOR_ORG_ID,
  SANDBOX_ZONE_REGISTRATION_TOKEN: TOKEN,
  SANDBOX_ZONE_REDIS_PASSWORD: REDIS_PASSWORD,
};

describe('seedSandboxZone', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does nothing outside sandbox mode', async () => {
    const { app, prisma } = makeApp();

    await seedSandboxZone(app, { ...zoneEnv, BROKKR_SANDBOX: 'false' });

    expect(prisma.zone.upsert).not.toHaveBeenCalled();
  });

  it('does nothing in a sandbox that carries neither value', async () => {
    const { app, prisma } = makeApp();

    await seedSandboxZone(app, { BROKKR_SANDBOX: 'true' });

    expect(prisma.zone.upsert).not.toHaveBeenCalled();
  });

  it.each(['SANDBOX_ZONE_REGISTRATION_TOKEN', 'SANDBOX_ZONE_REDIS_PASSWORD'])(
    'refuses a sandbox that carries only %s',
    async (key) => {
      const { app, prisma } = makeApp();

      await expect(seedSandboxZone(app, { BROKKR_SANDBOX: 'true', [key]: 'value' })).rejects.toThrow(/together/);
      expect(prisma.zone.upsert).not.toHaveBeenCalled();
    },
  );

  it('refuses to run before the sandbox seed made the Owner', async () => {
    const { app, prisma } = makeApp({ owner: false });

    await expect(seedSandboxZone(app, zoneEnv)).rejects.toThrow(/Owner is missing/);
    expect(prisma.zone.upsert).not.toHaveBeenCalled();
  });

  it('writes the zone of the operator org, the credential hash and the token hash', async () => {
    const { app, prisma } = makeApp();
    const before = Date.now();

    await seedSandboxZone(app, zoneEnv);

    expect(prisma.user.findUnique).toHaveBeenCalledWith({
      where: { email: 'admin@brokkr.local' },
      select: { id: true },
    });
    expect(prisma.zone.upsert).toHaveBeenCalledWith({
      where: { id: SANDBOX_ZONE_ID },
      update: {},
      create: {
        id: SANDBOX_ZONE_ID,
        name: SANDBOX_ZONE_NAME,
        uuidSuffix: SANDBOX_ZONE_ID.slice(-5),
        organizationId: OPERATOR_ORG_ID,
      },
    });
    expect(prisma.zoneRedisCredential.upsert).toHaveBeenCalledWith({
      where: { zoneId: SANDBOX_ZONE_ID },
      create: { zoneId: SANDBOX_ZONE_ID, passwordHash: sha256Hex(REDIS_PASSWORD) },
      update: { passwordHash: sha256Hex(REDIS_PASSWORD) },
    });
    const [{ data }] = prisma.zoneRegistrationToken.create.mock.calls[0];
    expect(data).toMatchObject({ tokenHash: sha256Hex(TOKEN), zoneId: SANDBOX_ZONE_ID, createdById: 'user-owner' });
    expect(data.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 30 * DAY_MS);
  });

  it('expires the unused seed tokens of the zone that an older allocation left', async () => {
    const { app, prisma } = makeApp();

    await seedSandboxZone(app, zoneEnv);

    const [{ where, data }] = prisma.zoneRegistrationToken.updateMany.mock.calls[0];
    expect(where).toMatchObject({
      zoneId: SANDBOX_ZONE_ID,
      createdById: 'user-owner',
      consumedAt: null,
      tokenHash: { not: sha256Hex(TOKEN) },
    });
    expect(data.expiresAt.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('keeps a token row that a hub restart finds', async () => {
    const { app, prisma } = makeApp({ existingToken: true });

    await seedSandboxZone(app, zoneEnv);

    expect(prisma.zoneRegistrationToken.findUnique).toHaveBeenCalledWith({
      where: { tokenHash: sha256Hex(TOKEN) },
      select: { id: true },
    });
    expect(prisma.zoneRegistrationToken.create).not.toHaveBeenCalled();
  });

  it('writes the two prefixes, the gateway and the DHCP pool of the zone once', async () => {
    const { app, prisma } = makeApp();

    await seedSandboxZone(app, zoneEnv);

    const statements = prisma.tx.$executeRaw.mock.calls.map(([strings, ...values]) => ({
      sql: (strings as readonly string[]).join('?'),
      values,
    }));
    expect(statements).toHaveLength(2);
    expect(statements[0].sql).toContain(`'MANAGEMENT'::"IpamRole"`);
    expect(statements[0].values).toEqual([
      SANDBOX_ZONE_IPAM.managementPrefixId,
      SANDBOX_ZONE_IPAM.managementCidr,
      OPERATOR_ORG_ID,
      SANDBOX_ZONE_ID,
    ]);
    expect(statements[1].sql).toContain(`'AUTHORITATIVE'::"DhcpMode"`);
    expect(statements[1].sql).toContain(`'PRIMARY'::"IpamRole"`);
    expect(statements[1].values).toEqual([
      SANDBOX_ZONE_IPAM.dataPrefixId,
      SANDBOX_ZONE_IPAM.dataCidr,
      OPERATOR_ORG_ID,
      SANDBOX_ZONE_ID,
    ]);
    expect(prisma.tx.ipAddress.create).toHaveBeenCalledWith({
      data: {
        id: SANDBOX_ZONE_IPAM.gatewayIpId,
        address: SANDBOX_ZONE_IPAM.gatewayAddress,
        organizationId: OPERATOR_ORG_ID,
      },
    });
    expect(prisma.tx.gateway.create).toHaveBeenCalledWith({
      data: {
        id: SANDBOX_ZONE_IPAM.gatewayId,
        prefixId: SANDBOX_ZONE_IPAM.dataPrefixId,
        gatewayIpId: SANDBOX_ZONE_IPAM.gatewayIpId,
      },
    });
    expect(prisma.tx.ipRange.create.mock.calls[0][0].data).toMatchObject({
      start: SANDBOX_ZONE_IPAM.poolStart,
      end: SANDBOX_ZONE_IPAM.poolEnd,
      prefixId: SANDBOX_ZONE_IPAM.dataPrefixId,
      zoneId: SANDBOX_ZONE_ID,
    });
  });

  it.each([{ seededPrefix: true }, { takenSubnet: true }])('writes no prefix when %o', async (options) => {
    const { app, prisma } = makeApp(options);

    await seedSandboxZone(app, zoneEnv);

    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it('never stores the plain token or the plain Redis password', async () => {
    const { app, prisma } = makeApp();

    await seedSandboxZone(app, zoneEnv);

    const written = JSON.stringify([
      prisma.zone.upsert.mock.calls,
      prisma.zoneRedisCredential.upsert.mock.calls,
      prisma.zoneRegistrationToken.create.mock.calls,
    ]);
    expect(written).not.toContain(TOKEN);
    expect(written).not.toContain(REDIS_PASSWORD);
  });
});
