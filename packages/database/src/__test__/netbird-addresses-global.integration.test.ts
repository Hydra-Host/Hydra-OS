// Proves the Netbird migration gathers every 100.125.0.0/16 address into the Netbird organization's no-VRF
// prefix, one live row per host. Each replay seeds and runs inside a transaction that is rolled back.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type Prisma, type PrismaClient } from '../index.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261207120000_netbird_addresses_global/migration.sql', import.meta.url),
  'utf8',
);

class Rollback extends Error {}

describe('Netbird addresses global migration', () => {
  if (!connectionString) {
    it.todo('skipped: DATABASE_URL not set — migration assertions require a live Postgres instance');
    return;
  }

  let prisma: PrismaClient;
  let netbirdOrg: string;
  let tenantOrg: string;

  async function replay<T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    let result: T | undefined;
    await prisma
      .$transaction(
        async (tx) => {
          result = await run(tx);
          throw new Rollback();
        },
        { timeout: 60_000 },
      )
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });
    if (result === undefined) throw new Error('replay produced no result');
    return result;
  }

  const insertPrefix = (tx: Prisma.TransactionClient, organizationId: string, prefix: string) =>
    tx.$executeRaw`
      INSERT INTO "Prefix" (id, prefix, "organizationId", "updatedAt")
      VALUES (gen_random_uuid()::text, ${prefix}::cidr, ${organizationId}, now())
    `;

  const livePrefixes = (tx: Prisma.TransactionClient) =>
    tx.$queryRaw<Array<{ prefix: string; organizationId: string; vrfId: string | null; zoneId: string | null }>>`
      SELECT prefix::text, "organizationId", "vrfId", "zoneId" FROM "Prefix"
      WHERE "organizationId" IN (${netbirdOrg}, ${tenantOrg}) AND "deletedAt" IS NULL
      ORDER BY prefix
    `;

  async function seedOverlay(tx: Prisma.TransactionClient, options: { twinOnAnotherInterface?: boolean } = {}) {
    const vrf = await tx.vrf.create({ data: { name: 'Netbird', organizationId: netbirdOrg } });
    const device = await tx.device.create({ data: { name: `netbird-${randomUUID()}` } });
    const wt0 = await tx.interface.create({ data: { name: 'wt0', deviceId: device.id } });
    await insertPrefix(tx, tenantOrg, '100.125.0.0/16');
    await insertPrefix(tx, tenantOrg, '100.64.9.0/24');
    const twin = await tx.ipAddress.create({
      data: {
        address: '100.125.0.5',
        organizationId: tenantOrg,
        interfaceId: options.twinOnAnotherInterface
          ? (await tx.interface.create({ data: { name: 'wt1', deviceId: device.id } })).id
          : null,
      },
    });
    await tx.device.update({ where: { id: device.id }, data: { primaryIp4Id: twin.id } });
    const onInterface = await tx.ipAddress.create({
      data: { address: '100.125.0.5', organizationId: netbirdOrg, vrfId: vrf.id, interfaceId: wt0.id },
    });
    const tenantOnly = await tx.ipAddress.create({ data: { address: '100.125.0.6', organizationId: tenantOrg } });
    const outside = await tx.ipAddress.create({ data: { address: '100.64.9.1', organizationId: tenantOrg } });
    return { deviceId: device.id, twin: twin.id, onInterface: onInterface.id, tenantOnly: tenantOnly.id, outside };
  }

  async function tenantOverlayPrefixId(tx: Prisma.TransactionClient) {
    const [row] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM "Prefix"
      WHERE "organizationId" = ${tenantOrg} AND prefix = '100.125.0.0/16'::cidr AND "deletedAt" IS NULL
    `;
    if (!row) throw new Error('the tenant overlay prefix is not seeded');
    return row.id;
  }

  const migrationOutcome = (tx: Prisma.TransactionClient) =>
    tx.$executeRawUnsafe(MIGRATION_SQL).then(
      () => 'migrated',
      (error: unknown) => String(error),
    );

  beforeAll(async () => {
    prisma = createPrismaClient({ connectionString: connectionString! });
    const foreign = await prisma.vrf.findFirst({ where: { name: 'Netbird', deletedAt: null } });
    if (foreign) {
      throw new Error(
        `the database has a live Netbird VRF of organization ${foreign.organizationId}, so the migration does nothing: use an empty database`,
      );
    }
    const owner = await prisma.organization.create({
      data: { name: `netbird-global-owner-${randomUUID()}`, tenantType: 'DemandCustomer' },
    });
    const tenant = await prisma.organization.create({
      data: { name: `netbird-global-tenant-${randomUUID()}`, tenantType: 'DemandCustomer' },
    });
    netbirdOrg = owner.id;
    tenantOrg = tenant.id;
  });

  afterAll(async () => {
    await prisma.organization.deleteMany({ where: { id: { in: [netbirdOrg, tenantOrg] } } });
    await prisma.$disconnect();
  });

  it('moves every overlay address into the Netbird organization with no VRF, one live row per host', async () => {
    const outcome = await replay(async (tx) => {
      const seeded = await seedOverlay(tx);
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      return {
        seeded,
        rows: await tx.ipAddress.findMany({ where: { organizationId: { in: [netbirdOrg, tenantOrg] } } }),
        primaryIp4Id: (await tx.device.findUniqueOrThrow({ where: { id: seeded.deviceId } })).primaryIp4Id,
      };
    });

    const scopeOf = (id: string) => {
      const row = outcome.rows.find((candidate) => candidate.id === id);
      return { organizationId: row?.organizationId, vrfId: row?.vrfId, live: row?.deletedAt === null };
    };
    expect(scopeOf(outcome.seeded.onInterface)).toEqual({ organizationId: netbirdOrg, vrfId: null, live: true });
    expect(scopeOf(outcome.seeded.tenantOnly)).toEqual({ organizationId: netbirdOrg, vrfId: null, live: true });
    expect(scopeOf(outcome.seeded.twin).live).toBe(false);
    expect(outcome.primaryIp4Id).toBe(outcome.seeded.onInterface);
    expect(scopeOf(outcome.seeded.outside.id)).toEqual({ organizationId: tenantOrg, vrfId: null, live: true });
  });

  it('leaves the overlay range to one prefix of the Netbird organization with no VRF and no zone', async () => {
    const prefixes = await replay(async (tx) => {
      await seedOverlay(tx);
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      return livePrefixes(tx);
    });

    expect(prefixes).toEqual([
      { prefix: '100.125.0.0/16', organizationId: netbirdOrg, vrfId: null, zoneId: null },
      { prefix: '100.64.9.0/24', organizationId: tenantOrg, vrfId: null, zoneId: null },
    ]);
  });

  it('gathers the staging overlay range and adds no prefix for the range without addresses', async () => {
    const outcome = await replay(async (tx) => {
      const vrf = await tx.vrf.create({ data: { name: 'Netbird', organizationId: netbirdOrg } });
      await insertPrefix(tx, tenantOrg, '100.95.0.0/16');
      await tx.ipAddress.create({ data: { address: '100.95.0.8', organizationId: netbirdOrg, vrfId: vrf.id } });
      const address = await tx.ipAddress.create({ data: { address: '100.95.0.7', organizationId: tenantOrg } });
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      return {
        prefixes: await livePrefixes(tx),
        organizationId: (await tx.ipAddress.findUniqueOrThrow({ where: { id: address.id } })).organizationId,
      };
    });

    expect(outcome.prefixes).toEqual([
      { prefix: '100.95.0.0/16', organizationId: netbirdOrg, vrfId: null, zoneId: null },
    ]);
    expect(outcome.organizationId).toBe(netbirdOrg);
  });

  it('leaves a customer network inside another environment overlay range untouched', async () => {
    const outcome = await replay(async (tx) => {
      await tx.vrf.create({ data: { name: 'Netbird', organizationId: netbirdOrg } });
      const vrf = await tx.vrf.create({ data: { name: 'customer', organizationId: tenantOrg } });
      await insertPrefix(tx, tenantOrg, '100.110.19.0/24');
      const address = await tx.ipAddress.create({
        data: { address: '100.110.19.48', organizationId: tenantOrg, vrfId: vrf.id },
      });
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      const row = await tx.ipAddress.findUniqueOrThrow({ where: { id: address.id } });
      return {
        prefixes: await livePrefixes(tx),
        address: { organizationId: row.organizationId, vrfId: row.vrfId },
        vrfId: vrf.id,
      };
    });

    expect(outcome.prefixes).toEqual([
      { prefix: '100.110.19.0/24', organizationId: tenantOrg, vrfId: null, zoneId: null },
    ]);
    expect(outcome.address).toEqual({ organizationId: tenantOrg, vrfId: outcome.vrfId });
  });

  it('changes nothing when no organization owns a Netbird VRF', async () => {
    const prefixes = await replay(async (tx) => {
      await insertPrefix(tx, tenantOrg, '100.125.0.0/16');
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      return livePrefixes(tx);
    });

    expect(prefixes).toEqual([{ prefix: '100.125.0.0/16', organizationId: tenantOrg, vrfId: null, zoneId: null }]);
  });

  it('aborts when one overlay host is live on two interfaces', async () => {
    const message = await replay(async (tx) => {
      await seedOverlay(tx, { twinOnAnotherInterface: true });
      return migrationOutcome(tx);
    });

    expect(message).toContain('one host is live on two interfaces');
  });

  it('aborts when a prefix to archive holds a gateway', async () => {
    const message = await replay(async (tx) => {
      const seeded = await seedOverlay(tx);
      await tx.gateway.create({
        data: { prefixId: await tenantOverlayPrefixId(tx), gatewayIpId: seeded.tenantOnly },
      });
      return migrationOutcome(tx);
    });

    expect(message).toContain('still hold a gateway or an IP range');
  });

  it('aborts when a prefix to archive holds a live IP range', async () => {
    const message = await replay(async (tx) => {
      await seedOverlay(tx);
      await tx.ipRange.create({
        data: {
          start: '100.125.1.10',
          end: '100.125.1.20',
          organizationId: tenantOrg,
          prefixId: await tenantOverlayPrefixId(tx),
        },
      });
      return migrationOutcome(tx);
    });

    expect(message).toContain('still hold a gateway or an IP range');
  });

  it('archives a prefix whose only IP range is deleted', async () => {
    const prefixes = await replay(async (tx) => {
      await seedOverlay(tx);
      await tx.ipRange.create({
        data: {
          start: '100.125.1.10',
          end: '100.125.1.20',
          organizationId: tenantOrg,
          prefixId: await tenantOverlayPrefixId(tx),
          deletedAt: new Date(),
        },
      });
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      return livePrefixes(tx);
    });

    expect(prefixes).toEqual([
      { prefix: '100.125.0.0/16', organizationId: netbirdOrg, vrfId: null, zoneId: null },
      { prefix: '100.64.9.0/24', organizationId: tenantOrg, vrfId: null, zoneId: null },
    ]);
  });

  it('changes nothing when two organizations own a Netbird VRF', async () => {
    const outcome = await replay(async (tx) => {
      await seedOverlay(tx);
      await tx.vrf.create({ data: { name: 'Netbird', organizationId: tenantOrg } });
      await tx.$executeRawUnsafe(MIGRATION_SQL);
      return {
        prefixes: await livePrefixes(tx),
        tenantRows: await tx.ipAddress.count({ where: { organizationId: tenantOrg, deletedAt: null } }),
      };
    });

    expect(outcome.prefixes).toEqual([
      { prefix: '100.125.0.0/16', organizationId: tenantOrg, vrfId: null, zoneId: null },
      { prefix: '100.64.9.0/24', organizationId: tenantOrg, vrfId: null, zoneId: null },
    ]);
    expect(outcome.tenantRows).toBe(3);
  });
});
