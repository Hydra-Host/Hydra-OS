// Runs the shipped legacy-zone-path delete inside a rolled-back transaction, including the case where a
// a later writer already wrote the uuidSuffix row for the same node, and deleted zones whose rows must stay.
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPrismaClient, type PrismaClient } from '../index.js';

const connectionString = process.env.DATABASE_URL;

const MIGRATION_SQL = readFileSync(
  new URL('../../prisma/migrations/20261116120000_bridge_facts_drop_legacy_zone_path/migration.sql', import.meta.url),
  'utf8',
);

class Rollback extends Error {}

describe.skipIf(!connectionString)('bridge facts legacy zone path delete (shipped SQL)', () => {
  let prisma: PrismaClient;

  beforeAll(() => {
    prisma = createPrismaClient({ connectionString: connectionString! });
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("drops the legacy default/default rows of live zones, suffix-less ones included, keeps deleted zones' observations, never hits a unique violation when the suffix row already exists, and is safe to re-run", async () => {
    let after: { zonePath: string; nodeName: string; factsHash: string }[] = [];
    let liveLegacyLeft = -1;
    let deletedZoneLegacyLeft = -1;

    await prisma
      .$transaction(async (tx) => {
        const org = await tx.organization.create({
          data: { name: `facts-legacy-path-${Date.now()}`, tenantType: 'DemandCustomer' },
        });
        const zone = await tx.zone.create({ data: { name: 'zone', organizationId: org.id } });
        const deletedZone = await tx.zone.create({
          data: { name: 'deleted-zone', organizationId: org.id, deletedAt: new Date() },
        });
        const suffixlessZone = await tx.zone.create({ data: { name: 'suffixless-zone', organizationId: org.id } });
        const suffix = zone.id.slice(-5);
        const node = `bridge-${Date.now()}`;
        const row = (zonePath: string, nodeName: string, factsHash: string) => ({
          zoneId: zone.id,
          zonePath,
          nodeName,
          collectedAt: new Date(),
          factsJson: {},
          factsHash,
        });
        await tx.bridgeFacts.createMany({
          data: [
            row(`default/default/${zone.id}`, node, 'legacy'),
            row(suffix, node, 'suffix'),
            row(`default/default/${zone.id}`, `${node}-only-legacy`, 'legacy-only'),
            row(`other/${zone.id}`, node, 'other'),
          ],
        });

        await tx.bridgeFacts.createMany({
          data: [deletedZone, suffixlessZone].map((z) => ({
            zoneId: z.id,
            zonePath: `default/default/${z.id}`,
            nodeName: node,
            collectedAt: new Date(),
            factsJson: {},
            factsHash: 'legacy',
          })),
        });
        await tx.bridgeFacts.create({
          data: {
            zoneId: null,
            zonePath: `default/default/hard-deleted-${Date.now()}`,
            nodeName: node,
            collectedAt: new Date(),
            factsJson: {},
            factsHash: 'legacy',
          },
        });

        await tx.$executeRawUnsafe(MIGRATION_SQL);
        await tx.$executeRawUnsafe(MIGRATION_SQL);

        after = await tx.bridgeFacts.findMany({
          where: { zoneId: zone.id },
          select: { zonePath: true, nodeName: true, factsHash: true },
          orderBy: { factsHash: 'asc' },
        });
        liveLegacyLeft = await tx.bridgeFacts.count({
          where: { zoneId: { in: [zone.id, suffixlessZone.id] }, zonePath: { startsWith: 'default/default/' } },
        });
        deletedZoneLegacyLeft = await tx.bridgeFacts.count({
          where: {
            OR: [{ zoneId: deletedZone.id }, { zoneId: null, nodeName: node }],
            zonePath: { startsWith: 'default/default/' },
          },
        });
        throw new Rollback();
      })
      .catch((error: unknown) => {
        if (!(error instanceof Rollback)) throw error;
      });

    expect(liveLegacyLeft).toBe(0);
    expect(deletedZoneLegacyLeft).toBe(2);
    expect(after.map((r) => r.factsHash)).toEqual(['other', 'suffix']);
    expect(after.find((r) => r.factsHash === 'suffix')?.zonePath).toHaveLength(5);
  });
});
