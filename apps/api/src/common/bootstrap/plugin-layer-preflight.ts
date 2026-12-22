// type imports only: the snapshot script loads this file before it may load the plugin registry
import type { DbLayerSwitch, PluginManagement } from '@hydrahost/plugins-config';
import { Client, DatabaseError } from 'pg';
import { z } from 'zod';

const UNDEFINED_TABLE = '42P01';
const RECOVERY =
  'Run "node dist/scripts/write-plugin-layer-snapshot.js" before the hub, or set HYDRAOS_PLUGIN_DB_LAYER=off to boot without the database layer.';

const latestRowSchema = z.object({ latest: z.number().int().nullable() });
const revisionRowSchema = z.object({ number: z.number().int(), document: z.unknown() });

export interface StoredLayer {
  revision: number;
  document: unknown;
}

export interface LayerSnapshotFacts {
  management: PluginManagement;
  switchValue: DbLayerSwitch;
  // null when the hub holds no revision
  latest: number | null;
  // the revision of the snapshot that the loader read, if it read one
  snapshotRevision: number | undefined;
  // true when the loader read a file or marker, which holds no revision when snapshotRevision is undefined
  snapshotRead?: boolean;
}

export type SnapshotAction = 'remove' | 'write-latest' | { pinned: number };

// the one decision table of the snapshot step and of the preflight that checks its result.
// remove also covers a hub that will not read the layer, so a file of an earlier start never stays
export function snapshotAction(management: PluginManagement, switchValue: DbLayerSwitch): SnapshotAction {
  if (management === 'off') return 'remove';
  switch (switchValue.mode) {
    case 'off':
      return 'remove';
    case 'pinned':
      return { pinned: switchValue.revision };
    case 'applied':
      return 'write-latest';
    default: {
      const unknown: never = switchValue;
      throw new Error(`Unknown plugin database layer switch: ${JSON.stringify(unknown)}`);
    }
  }
}

export function assertLayerSnapshot(facts: LayerSnapshotFacts): void {
  const action = snapshotAction(facts.management, facts.switchValue);
  if (action === 'remove') return;
  const expected = action === 'write-latest' ? facts.latest : action.pinned;
  const actual = facts.snapshotRevision ?? null;
  if (expected === actual) return;
  throw new Error(`${mismatch(facts.switchValue, expected, actual, facts.snapshotRead === true)} ${RECOVERY}`);
}

function mismatch(switchValue: DbLayerSwitch, expected: number | null, actual: number | null, read: boolean): string {
  const none = read ? 'the snapshot holds no revision' : 'no snapshot exists';
  const held = actual === null ? none : `the snapshot holds revision ${actual}`;
  if (switchValue.mode === 'pinned') {
    return `HYDRAOS_PLUGIN_DB_LAYER pins plugin config revision ${expected}, but ${held} (HYDRAOS_PLUGIN_LAYER_SNAPSHOT).`;
  }
  if (expected === null) {
    return `The hub has no plugin config revision, but ${held} (HYDRAOS_PLUGIN_LAYER_SNAPSHOT).`;
  }
  if (actual === null && !read) {
    return `The hub has plugin config revision ${expected}, but the snapshot step did not run (HYDRAOS_PLUGIN_LAYER_SNAPSHOT).`;
  }
  return `The hub has plugin config revision ${expected}, but ${held} (HYDRAOS_PLUGIN_LAYER_SNAPSHOT).`;
}

// the hub runs this before Nest builds the Prisma module, so the read goes through pg
export async function checkLayerSnapshot(
  facts: Omit<LayerSnapshotFacts, 'latest'>,
  connectionString: string | undefined,
  readLatest: (connectionString: string) => Promise<number | null> = readLatestRevision,
): Promise<void> {
  const action = snapshotAction(facts.management, facts.switchValue);
  if (action === 'remove') return;
  // a pinned revision needs no read of the latest one
  if (action !== 'write-latest') return assertLayerSnapshot({ ...facts, latest: null });
  const url = connectionString?.trim() ?? '';
  if (url === '') return;
  assertLayerSnapshot({ ...facts, latest: await readLatest(url) });
}

export async function readLatestRevision(connectionString: string, sslCa?: string): Promise<number | null> {
  const rows = await queryRevisions(
    connectionString,
    sslCa,
    'SELECT max(number) AS latest FROM plugin_config_revisions',
    [],
  );
  return rows === null ? null : latestRowSchema.parse(rows[0]).latest;
}

// revision null reads the newest one. Null when the row or the table does not exist.
export async function readStoredLayer(
  connectionString: string,
  revision: number | null,
  sslCa?: string,
): Promise<StoredLayer | null> {
  const rows =
    revision === null
      ? await queryRevisions(
          connectionString,
          sslCa,
          'SELECT number, document FROM plugin_config_revisions ORDER BY number DESC LIMIT 1',
          [],
        )
      : await queryRevisions(
          connectionString,
          sslCa,
          'SELECT number, document FROM plugin_config_revisions WHERE number = $1',
          [revision],
        );
  if (rows === null || rows.length === 0) return null;
  const row = revisionRowSchema.parse(rows[0]);
  return { revision: row.number, document: row.document };
}

// null for a database that has no revision table yet: a hub that never migrated has no revision
async function queryRevisions(
  connectionString: string,
  sslCa: string | undefined,
  text: string,
  values: number[],
): Promise<unknown[] | null> {
  const client = new Client(sslCa === undefined ? { connectionString } : { connectionString, ssl: { ca: sslCa } });
  await client.connect();
  try {
    const result = await client.query(text, values);
    const rows: unknown[] = result.rows;
    return rows;
  } catch (error) {
    if (error instanceof DatabaseError && error.code === UNDEFINED_TABLE) return null;
    throw error;
  } finally {
    await client.end();
  }
}
