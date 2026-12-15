// Proves 0004 applies through the plugin migrator and that the service's template SQL matches the table.
// Needs DATABASE_URL on a disposable, Prisma-migrated Postgres; each test drops plugin_netris and its migration rows.
import { PluginMigrator } from '@hydrahost/plugin-runtime';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { netrisManifest } from '../../plugin';
import { ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING } from '../netris-device.service';
import { deleteNetrisId, recordNetrisId, replaceNetrisId, storedNetrisId } from '../netris-id-mapping';
import { migrationsDir, migrationVersions } from './migration-versions';

const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined || connectionString === '') {
  throw new Error('DATABASE_URL is required for the netris migration integration test');
}

const manifest = { ...netrisManifest, migrationsDir };
const quiet = { log: () => undefined, warn: () => undefined };

let pg: Client;

const reset = async () => {
  await pg.query('DROP SCHEMA IF EXISTS plugin_netris CASCADE');
  await pg.query('DELETE FROM _brokkr_plugin_migrations WHERE plugin_id = $1', [manifest.id]);
};

function serviceOverPg() {
  const db = {
    $queryRawUnsafe: async (sql: string, ...values: unknown[]) => (await pg.query(sql, values)).rows,
    $executeRawUnsafe: async (sql: string, ...values: unknown[]) => (await pg.query(sql, values)).rowCount ?? 0,
  };
  return {
    stored: (zoneId: string, networkType: string) =>
      storedNetrisId(db, ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING, [zoneId, networkType]),
    record: (zoneId: string, networkType: string, netrisTemplateId: number) =>
      recordNetrisId(db, ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING, [zoneId, networkType], netrisTemplateId),
    replace: (zoneId: string, networkType: string, netrisTemplateId: number) =>
      replaceNetrisId(db, ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING, [zoneId, networkType], netrisTemplateId),
    remove: (zoneId: string, networkType: string) =>
      deleteNetrisId(db, ZONE_SERVER_CLUSTER_TEMPLATE_MAPPING, [zoneId, networkType]),
  };
}

beforeAll(async () => {
  pg = new Client({ connectionString });
  await pg.connect();
});

afterAll(async () => {
  await pg.end();
});

beforeEach(reset);
afterEach(reset);

describe('0004 zone_server_cluster_template', () => {
  it('applies every migration once and skips them on a second boot', async () => {
    const migrator = new PluginMigrator(connectionString, quiet);

    await migrator.applyAll([manifest]);
    await migrator.applyAll([manifest]);

    const applied = await pg.query<{ version: string }>(
      'SELECT version FROM _brokkr_plugin_migrations WHERE plugin_id = $1 ORDER BY version',
      [manifest.id],
    );
    expect(applied.rows.map((row) => row.version)).toEqual(migrationVersions());
    expect((await pg.query("SELECT to_regclass('plugin_netris.zone_server_cluster_template') AS t")).rows[0]?.t,
    ).toBe('plugin_netris.zone_server_cluster_template');
  });

  it('reads no id for an unmapped zone, stores one per network type, and keeps it when a second record races in', async () => {
    await new PluginMigrator(connectionString, quiet).applyAll([manifest]);
    const { stored, record } = serviceOverPg();

    expect(await stored('zone-1', 'infiniband')).toBeNull();

    await record('zone-1', 'infiniband', 61);
    await record('zone-1', 'infiniband', 77);
    await record('zone-1', 'roce', 88);

    expect(await stored('zone-1', 'infiniband')).toBe(61);
    expect(await stored('zone-1', 'roce')).toBe(88);
    expect((await pg.query('SELECT 1 FROM plugin_netris.zone_server_cluster_template')).rows).toHaveLength(2);
  });

  it('replaces and removes the id of one network type and leaves the other', async () => {
    await new PluginMigrator(connectionString, quiet).applyAll([manifest]);
    const { stored, record, replace, remove } = serviceOverPg();
    await record('zone-1', 'infiniband', 61);
    await record('zone-1', 'roce', 88);

    await replace('zone-1', 'infiniband', 77);
    await replace('zone-1', 'ethernet', 5);
    await remove('zone-1', 'roce');

    expect(await stored('zone-1', 'infiniband')).toBe(77);
    expect(await stored('zone-1', 'ethernet')).toBe(5);
    expect(await stored('zone-1', 'roce')).toBeNull();
  });
});
