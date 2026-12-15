// Proves the zone site guard and the site mapping writes against Postgres: a real core Cluster row joined to a
// plugin_netris.vpc row. Needs DATABASE_URL on a disposable, Prisma-migrated Postgres; each test drops plugin_netris.
import { randomUUID } from 'node:crypto';

import { PluginMigrator } from '@hydrahost/plugin-runtime';
import { createTestRequestContext } from '@hydrahost/plugin-sdk/testing';
import { ConflictException } from '@nestjs/common';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { netrisManifest } from '../../plugin';
import { storedNetrisId } from '../netris-id-mapping';
import { NetrisMappingService } from '../netris-mapping.service';
import { ZONE_SITE_MAPPING } from '../netris-vpc.service';
import { migrationsDir } from './migration-versions';

const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined || connectionString === '') {
  throw new Error('DATABASE_URL is required for the netris mapping integration test');
}

const manifest = { ...netrisManifest, migrationsDir };
const quiet = { log: () => undefined, warn: () => undefined };

const org = randomUUID();
const zoneWithVpc = randomUUID();
const zoneWithoutVpc = randomUUID();
const cluster = randomUUID();

let pg: Client;

function serviceOverPg(): { service: NetrisMappingService; stored: (zoneId: string) => Promise<number | null> } {
  const db = {
    $queryRawUnsafe: async (sql: string, ...values: unknown[]) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql: string, ...values: unknown[]) => (await pg.query(sql, values)).rowCount ?? 0,
    $transaction: async (work: (tx: unknown) => Promise<unknown>) => {
      await pg.query('BEGIN');
      try {
        const result = await work(db);
        await pg.query('COMMIT');
        return result;
      } catch (error) {
        await pg.query('ROLLBACK');
        throw error;
      }
    },
    zone: {
      findUnique: async ({ where }: { where: { id: string } }) =>
        (await pg.query('SELECT "deletedAt", "uuidSuffix" FROM "Zone" WHERE id = $1', [where.id])).rows[0] ?? null,
    },
  };
  const netris = {
    getSites: async () => ({
      data: [
        { id: 61, name: 'site-a' },
        { id: 77, name: 'site-b' },
      ],
    }),
  };
  return {
    service: Reflect.construct(NetrisMappingService, [db, netris, createTestRequestContext()]),
    stored: (zoneId) => storedNetrisId(db, ZONE_SITE_MAPPING, [zoneId]),
  };
}

const dropPluginSchema = async () => {
  await pg.query('DROP SCHEMA IF EXISTS plugin_netris CASCADE');
  await pg.query('DELETE FROM _brokkr_plugin_migrations WHERE plugin_id = $1', [manifest.id]);
};

beforeAll(async () => {
  pg = new Client({ connectionString });
  await pg.connect();
  await pg.query(`INSERT INTO "Organization" (id, name, "tenantType") VALUES ($1, 'Acme', 'DemandCustomer')`, [org]);
  await pg.query(
    `INSERT INTO "Zone" (id, name, "organizationId", "updatedAt") VALUES ($1, 'with-vpc', $3, now()), ($2, 'without-vpc', $3, now())`,
    [zoneWithVpc, zoneWithoutVpc, org],
  );
  await pg.query(
    `INSERT INTO "Cluster" (id, "dateUpdated", name, provider, "organizationId", "zoneId") VALUES ($1, now(), 'netris', 'netris', $2, $3)`,
    [cluster, org, zoneWithVpc],
  );
});

afterAll(async () => {
  await pg.query('DELETE FROM "Cluster" WHERE id = $1', [cluster]);
  await pg.query('DELETE FROM "Zone" WHERE id = ANY($1)', [[zoneWithVpc, zoneWithoutVpc]]);
  await pg.query('DELETE FROM "Organization" WHERE id = $1', [org]);
  await pg.end();
});

beforeEach(async () => {
  await dropPluginSchema();
  await new PluginMigrator(connectionString, quiet).applyAll([manifest]);
  await pg.query(
    `INSERT INTO plugin_netris.vpc (cluster_id, organization_id, netris_tenant_id, netris_vpc_id, netris_vnet_id)
     VALUES ($1, $2, 1, 2, 3)`,
    [cluster, org],
  );
});

afterEach(dropPluginSchema);

describe('NetrisMappingService over Postgres', () => {
  it('sets, replaces and removes the site of a zone that has no VPC', async () => {
    const { service, stored } = serviceOverPg();

    await service.setZoneSite(zoneWithoutVpc, 61);
    await service.setZoneSite(zoneWithoutVpc, 77);
    expect(await stored(zoneWithoutVpc)).toBe(77);

    await service.deleteZoneSite(zoneWithoutVpc);
    expect(await stored(zoneWithoutVpc)).toBeNull();
  });

  it('refuses to move or drop the site of a zone whose cluster has a VPC row, and rolls nothing in', async () => {
    const { service, stored } = serviceOverPg();
    await pg.query('INSERT INTO plugin_netris.zone_site (zone_id, netris_site_id) VALUES ($1, 61)', [zoneWithVpc]);

    await expect(service.setZoneSite(zoneWithVpc, 77)).rejects.toBeInstanceOf(ConflictException);
    await expect(service.deleteZoneSite(zoneWithVpc)).rejects.toBeInstanceOf(ConflictException);
    expect(await stored(zoneWithVpc)).toBe(61);

    await expect(service.setZoneSite(zoneWithVpc, 61)).resolves.toMatchObject({ netrisSiteId: 61 });
  });

  it('refuses any site for a zone that has a VPC, no stored row and no site by name', async () => {
    const { service, stored } = serviceOverPg();

    await expect(service.setZoneSite(zoneWithVpc, 61)).rejects.toBeInstanceOf(ConflictException);
    expect(await stored(zoneWithVpc)).toBeNull();
  });

  it('leaves the transaction usable after a refused write', async () => {
    const { service, stored } = serviceOverPg();

    await expect(service.setZoneSite(zoneWithVpc, 61)).rejects.toBeInstanceOf(ConflictException);
    await service.setZoneSite(zoneWithoutVpc, 61);

    expect(await stored(zoneWithoutVpc)).toBe(61);
  });
});
