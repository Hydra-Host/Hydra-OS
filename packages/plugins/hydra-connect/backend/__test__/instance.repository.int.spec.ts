// Proves the plugin migrations install no core trigger, and the repositories' SQL against Postgres, through a client pinned
// to the plugin schema as the hub's PLUGIN_SCHEMA_DB is. Rows are committed; each test cleans up.
import { join } from 'path';

import { PluginMigrator } from '@hydrahost/plugin-runtime';
import type { PluginSchemaDb } from '@hydrahost/plugin-sdk';
import { Pool } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import hydraConnectManifest from '../../plugin';
import { InstanceRepository } from '../instance.repository';
import { UsageNoticeRepository } from '../usage-notice.repository';

const connectionString = process.env.DATABASE_URL;
if (connectionString === undefined || connectionString === '') {
  throw new Error('DATABASE_URL is required for the hydra-connect instance integration test');
}

const rowsSchema = z.array(z.record(z.string(), z.unknown()));

function parameterized(strings: TemplateStringsArray, values: unknown[]) {
  return { text: strings.reduce((sql, part, i) => `${sql}$${i}${part}`), values };
}

function schemaDb(pool: Pool): PluginSchemaDb {
  return {
    $queryRaw: async <T>(strings: TemplateStringsArray, ...values: unknown[]): Promise<T> => {
      const { rows }: { rows: unknown } = await pool.query(parameterized(strings, values));
      return z.custom<T>((value) => rowsSchema.safeParse(value).success).parse(rows);
    },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) =>
      (await pool.query(parameterized(strings, values))).rowCount ?? 0,
  };
}

const manifest = { ...hydraConnectManifest, migrationsDir: join(__dirname, '..', '..', 'database', 'migrations') };
const INSTANCE_ID = 'bi_01h455vb4pex5vsknk084sn02q';

describe('InstanceRepository against Postgres', () => {
  const pool = new Pool({ connectionString, max: 2 });
  const pinned = new Pool({ connectionString, max: 2, options: `-c search_path=${hydraConnectManifest.schemaName}` });
  const repo = new InstanceRepository(schemaDb(pinned));
  const usageNotice = new UsageNoticeRepository(schemaDb(pinned));

  beforeAll(async () => {
    await pool.query('DROP SCHEMA IF EXISTS plugin_hydra_connect CASCADE');
    await pool.query('DELETE FROM _brokkr_plugin_migrations WHERE plugin_id = $1', [manifest.id]);
    await new PluginMigrator(connectionString, { log: () => {}, warn: () => {} }).applyAll([manifest]);
  });

  afterEach(async () => {
    await pool.query('DELETE FROM plugin_hydra_connect.instance');
    await pool.query('DELETE FROM plugin_hydra_connect.usage_notice');
  });

  afterAll(async () => {
    await pool.end();
    await pinned.end();
  });

  it('puts no trigger on any core table', async () => {
    const { rows } = await pool.query<{ tgname: string }>(
      `SELECT t.tgname FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
       JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'plugin_hydra_connect'`,
    );
    expect(rows).toEqual([]);
  });

  it('inserts the singleton once and reads it back', async () => {
    expect(await repo.find()).toBeNull();

    const inserted = await repo.insert(INSTANCE_ID, 'hck_first');

    expect(inserted).toMatchObject({ instanceId: INSTANCE_ID, apiKey: 'hck_first', lastEventSentAt: null });
    expect(await repo.insert('bi_01h455vb4pex5vsknk084sn02r', 'hck_second')).toBeNull();
    expect(await repo.find()).toMatchObject({ instanceId: INSTANCE_ID, apiKey: 'hck_first' });
  });

  it('deletes only the row holding the given instance id', async () => {
    await repo.insert(INSTANCE_ID, 'hck_first');

    await repo.deleteIfInstance('bi_01h455vb4pex5vsknk084sn02r');
    expect(await repo.find()).not.toBeNull();

    await repo.deleteIfInstance(INSTANCE_ID);
    expect(await repo.find()).toBeNull();
  });

  it('records the heartbeat, the last event sent, and an update notice', async () => {
    await repo.insert(INSTANCE_ID, 'hck_first');

    expect((await repo.find())?.lastHeartbeatAt).toBeNull();
    await repo.recordHeartbeat();
    await repo.recordEventsSent();
    const row = await repo.find();
    expect(row?.lastHeartbeatAt).toBeInstanceOf(Date);
    expect(row?.lastEventSentAt).toBeInstanceOf(Date);

    const at = new Date('2026-10-02T08:00:00.000Z');
    await repo.recordUpdateNotice({ version: '2.4.0', url: 'https://example.test/r/2.4.0', at });
    expect(await repo.find()).toMatchObject({
      updateNoticeVersion: '2.4.0',
      updateNoticeUrl: 'https://example.test/r/2.4.0',
      updateNoticeAt: at,
    });
  });

  it('keeps the first usage-notice dismissal', async () => {
    expect(await usageNotice.dismissedAt()).toBeNull();

    await usageNotice.dismiss();
    expect(await usageNotice.dismissedAt()).toBeInstanceOf(Date);
    const seeded = new Date('2020-01-01T00:00:00.000Z');
    await pool.query('UPDATE plugin_hydra_connect.usage_notice SET dismissed_at = $1 WHERE id = 1', [seeded]);

    await usageNotice.dismiss();

    expect(await usageNotice.dismissedAt()).toEqual(seeded);
  });
});
