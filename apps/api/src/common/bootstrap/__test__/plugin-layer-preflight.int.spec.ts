// The pg readers of the preflight and the snapshot script as a process, against a migrated Postgres.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createFreshDatabase, type FreshDatabase } from '../../../__test__/fresh-database';
import { readLatestRevision, readStoredLayer } from '../plugin-layer-preflight';

const apiDir = path.resolve(__dirname, '../../../..');
const tsxCli = createRequire(path.join(apiDir, 'package.json')).resolve('tsx/cli');
const SECRET = 'value-that-must-not-print';
const DOCUMENT = {
  plugins: [{ package: '@hydrahost/plugin-hello-world', enabled: true, settings: { greeting: SECRET } }],
  bind: {},
  prefer: {},
  grants: {},
};

describe('plugin layer snapshot (real migrated Postgres)', () => {
  let database: FreshDatabase | undefined;
  let client: pg.Client;
  let dir: string;
  let file: string;

  const insert = async (document: unknown): Promise<number> => {
    const result = await client.query<{ number: number }>(
      `INSERT INTO plugin_config_revisions (document, changes) VALUES ($1, '[]') RETURNING number`,
      [JSON.stringify(document)],
    );
    return result.rows[0].number;
  };

  const runStep = (env: Record<string, string>) =>
    spawnSync(process.execPath, [tsxCli, 'src/scripts/write-plugin-layer-snapshot.ts'], {
      cwd: apiDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        DATABASE_URL: database?.url ?? '',
        HYDRAOS_PLUGIN_LAYER_SNAPSHOT: file,
        HYDRAOS_PLUGIN_MANAGEMENT: 'config',
        HYDRAOS_PLUGIN_DB_LAYER: '',
        ...env,
      },
    });

  beforeAll(async () => {
    database = await createFreshDatabase('hydraos_plugin_layer_snapshot');
    client = new pg.Client({ connectionString: database.url });
    await client.connect();
    dir = mkdtempSync(path.join(tmpdir(), 'hydraos-plugin-layer-'));
    file = path.join(dir, 'snapshot.json');
  }, 180_000);

  afterAll(async () => {
    await client?.end();
    await database?.drop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  beforeEach(async () => {
    await client.query('TRUNCATE plugin_config_revisions RESTART IDENTITY');
    rmSync(file, { force: true });
  });

  it('reads no revision from an empty table', async () => {
    expect(await readLatestRevision(database?.url ?? '')).toBeNull();
    expect(await readStoredLayer(database?.url ?? '', null)).toBeNull();
    expect(await readStoredLayer(database?.url ?? '', 1)).toBeNull();
  });

  it('reads the latest revision and one revision by number', async () => {
    const first = await insert(DOCUMENT);
    const second = await insert({ ...DOCUMENT, plugins: [] });

    expect(await readLatestRevision(database?.url ?? '')).toBe(second);
    expect(await readStoredLayer(database?.url ?? '', null)).toEqual({
      revision: second,
      document: { ...DOCUMENT, plugins: [] },
    });
    expect(await readStoredLayer(database?.url ?? '', first)).toEqual({ revision: first, document: DOCUMENT });
  });

  it('reads no revision from a database with no revision table', async () => {
    const bare = await createFreshDatabase('hydraos_plugin_layer_bare');
    try {
      const admin = new pg.Client({ connectionString: bare.url });
      await admin.connect();
      await admin.query('DROP TABLE plugin_config_revisions');
      await admin.end();

      expect(await readLatestRevision(bare.url)).toBeNull();
      expect(await readStoredLayer(bare.url, null)).toBeNull();
    } finally {
      await bare.drop();
    }
  }, 180_000);

  it('the step writes the latest revision with owner-only mode and prints no setting value', async () => {
    await insert({ ...DOCUMENT, plugins: [] });
    const latest = await insert(DOCUMENT);

    const run = runStep({});

    expect(run.status).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ revision: latest, layer: DOCUMENT });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(run.stdout).toContain(`Wrote plugin config revision ${latest} to ${file}`);
    expect(run.stdout + run.stderr).not.toContain(SECRET);
  }, 120_000);

  it('the step writes the pinned revision', async () => {
    const pinned = await insert({ ...DOCUMENT, plugins: [] });
    await insert(DOCUMENT);

    const run = runStep({ HYDRAOS_PLUGIN_DB_LAYER: String(pinned) });

    expect(run.status).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ revision: pinned, layer: { ...DOCUMENT, plugins: [] } });
  }, 120_000);

  it('the step stops with exit code 1 for a pinned revision that does not exist', async () => {
    await insert(DOCUMENT);

    const run = runStep({ HYDRAOS_PLUGIN_DB_LAYER: '41' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('HYDRAOS_PLUGIN_DB_LAYER pins plugin config revision 41, which does not exist');
    expect(existsSync(file)).toBe(false);
  }, 120_000);

  it.each([
    ['management is off', { HYDRAOS_PLUGIN_MANAGEMENT: 'off' }],
    ['the switch is off', { HYDRAOS_PLUGIN_DB_LAYER: 'off' }],
  ])('the step removes an earlier snapshot and exits 0 when %s', async (_name, env) => {
    await insert(DOCUMENT);
    writeFileSync(file, 'not a snapshot');

    const run = runStep(env);

    expect(run.status).toBe(0);
    expect(existsSync(file)).toBe(false);
  }, 120_000);

  it('the step writes a marker when no revision exists, also over a broken earlier snapshot', async () => {
    writeFileSync(file, 'not a snapshot');

    const run = runStep({});

    expect(run.status).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ revision: null });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }, 120_000);

  it('the step stops and names the path and the variable when the snapshot path is not writable', async () => {
    const unwritable = path.join(dir, 'missing-directory', 'snapshot.json');

    const run = runStep({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: unwritable });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(`Cannot write the plugin config snapshot ${unwritable}`);
    expect(run.stderr).toContain('HYDRAOS_PLUGIN_LAYER_SNAPSHOT');
  }, 120_000);

  it('the step stops with no value in its output for a stored document that is not a layer document', async () => {
    await insert({ ...DOCUMENT, extends: [SECRET] });

    const run = runStep({});

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('does not hold a valid layer document');
    expect(run.stdout + run.stderr).not.toContain(SECRET);
    expect(existsSync(file)).toBe(false);
  }, 120_000);

  it('the step stops with exit code 1 when DATABASE_URL is empty', async () => {
    await insert(DOCUMENT);

    const run = runStep({ DATABASE_URL: '' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('DATABASE_URL is required');
    expect(existsSync(file)).toBe(false);
  }, 120_000);

  it('the step exits 0 and writes no file when the snapshot variable is not set', async () => {
    await insert(DOCUMENT);

    const run = runStep({ HYDRAOS_PLUGIN_LAYER_SNAPSHOT: '' });

    expect(run.status).toBe(0);
    expect(run.stdout).toContain('HYDRAOS_PLUGIN_LAYER_SNAPSHOT is not set');
    expect(existsSync(file)).toBe(false);
  }, 120_000);
});
