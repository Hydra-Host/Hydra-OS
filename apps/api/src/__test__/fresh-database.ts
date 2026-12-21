// createFreshDatabase copies a migrated template database, which the first caller builds under an advisory lock.
// No session may stay on a template, so it is built as <name>_building, renamed and closed to connections.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import pg from 'pg';

import { getErrorMessage } from '../common/error-utils';

const databasePackageDir = path.resolve(__dirname, '../../../../packages/database');
const prismaCli = createRequire(path.join(databasePackageDir, 'package.json')).resolve('prisma/build/index.js');
const migrationsDir = path.join(databasePackageDir, 'prisma', 'migrations');
const TEMPLATE_PREFIX = 'hydraos_int_template_';
const BUILDING_SUFFIX = '_building';
const TEMPLATE_KEEP_MS = 24 * 60 * 60 * 1_000;

export interface FreshDatabase {
  url: string;
  drop(): Promise<void>;
}

export async function isReachable(serverUrl: string): Promise<boolean> {
  const client = new pg.Client({ connectionString: serverUrl, connectionTimeoutMillis: 2_000 });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
}

export function toServerUrl(raw: string): string {
  const url = new URL(raw);
  url.pathname = '/postgres';
  return url.toString();
}

async function startDockerPostgres(): Promise<{ serverUrl: string; containerId: string }> {
  const run = spawnSync(
    'docker',
    [
      'run',
      '-d',
      '--rm',
      '-e',
      'POSTGRES_PASSWORD=postgres',
      '-e',
      'POSTGRES_USER=postgres',
      '-e',
      'POSTGRES_DB=postgres',
      '-p',
      '127.0.0.1:0:5432',
      'postgres:16-alpine',
    ],
    { encoding: 'utf8' },
  );
  if (run.status !== 0) {
    throw new Error(
      `unable to start Docker Postgres for integration test: ${run.stderr || getErrorMessage(run.error)}`,
    );
  }
  const containerId = run.stdout.trim();
  const portOut = execFileSync('docker', ['port', containerId, '5432/tcp'], { encoding: 'utf8' });
  const port = portOut.split('\n')[0]?.split(':').pop()?.trim();
  const serverUrl = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;

  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await isReachable(serverUrl)) return { serverUrl, containerId };
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  spawnSync('docker', ['stop', containerId]);
  throw new Error('Docker Postgres did not become ready in time');
}

function withDatabase(serverUrl: string, name: string): string {
  const url = new URL(serverUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

function templateName(): string {
  const hash = createHash('sha256');
  const entries = readdirSync(migrationsDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  for (const { name } of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    hash.update(name);
    hash.update(readFileSync(path.join(migrationsDir, name, 'migration.sql')));
  }
  return `${TEMPLATE_PREFIX}${hash.digest('hex').slice(0, 12)}`;
}

async function databaseExists(admin: pg.Client, name: string): Promise<boolean> {
  const found = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
  return found.rowCount === 1;
}

async function buildTemplate(admin: pg.Client, serverUrl: string, name: string): Promise<void> {
  // a template that another checkout built in the last day stays, or two checkouts with different migrations
  // on one Postgres would rebuild the template of each other for every spec file
  const builtAfter = new Date(Date.now() - TEMPLATE_KEEP_MS).toISOString();
  const templates = await admin.query<{ datname: string; built: string | null }>(
    "SELECT datname, shobj_description(oid, 'pg_database') AS built FROM pg_database WHERE datname LIKE $1",
    [`${TEMPLATE_PREFIX}%`],
  );
  for (const { datname, built } of templates.rows) {
    if (datname.endsWith(BUILDING_SUFFIX) || (built ?? '') < builtAfter) {
      await admin.query(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
    }
  }

  const building = `${name}${BUILDING_SUFFIX}`;
  await admin.query(`CREATE DATABASE "${building}"`);
  execFileSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
    cwd: databasePackageDir,
    env: { ...process.env, DATABASE_URL: withDatabase(serverUrl, building) },
    stdio: 'pipe',
  });
  await admin.query(`ALTER DATABASE "${building}" RENAME TO "${name}"`);
  await admin.query(`ALTER DATABASE "${name}" ALLOW_CONNECTIONS false`);
  await admin.query(`COMMENT ON DATABASE "${name}" IS '${new Date().toISOString()}'`);
}

async function copyTemplate(serverUrl: string, name: string): Promise<void> {
  const template = templateName();
  const admin = new pg.Client({ connectionString: serverUrl });
  await admin.connect();
  try {
    await admin.query('SELECT pg_advisory_lock_shared(hashtext($1))', [TEMPLATE_PREFIX]);
    if (!(await databaseExists(admin, template))) {
      await admin.query('SELECT pg_advisory_unlock_shared(hashtext($1))', [TEMPLATE_PREFIX]);
      await admin.query('SELECT pg_advisory_lock(hashtext($1))', [TEMPLATE_PREFIX]);
      if (!(await databaseExists(admin, template))) await buildTemplate(admin, serverUrl, template);
      await admin.query('SELECT pg_advisory_lock_shared(hashtext($1))', [TEMPLATE_PREFIX]);
      await admin.query('SELECT pg_advisory_unlock(hashtext($1))', [TEMPLATE_PREFIX]);
    }
    await admin.query(`CREATE DATABASE "${name}" TEMPLATE "${template}"`);
  } finally {
    await admin.end().catch(() => undefined);
  }
}

export async function createFreshDatabase(prefix: string): Promise<FreshDatabase> {
  let serverUrl: string;
  let containerId: string | undefined;
  const provided = process.env.E2E_DATABASE_SERVER_URL ?? process.env.DATABASE_URL;
  if (provided && (await isReachable(toServerUrl(provided)))) {
    serverUrl = toServerUrl(provided);
  } else {
    ({ serverUrl, containerId } = await startDockerPostgres());
  }

  const name = `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const url = withDatabase(serverUrl, name);

  const drop = async (): Promise<void> => {
    const cleanup = new pg.Client({ connectionString: serverUrl });
    try {
      await cleanup.connect();
      await cleanup.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
        [name],
      );
      await cleanup.query(`DROP DATABASE IF EXISTS "${name}"`);
    } finally {
      await cleanup.end().catch(() => undefined);
      if (containerId) spawnSync('docker', ['stop', containerId]);
    }
  };

  try {
    await copyTemplate(serverUrl, name);
  } catch (error) {
    await drop().catch(() => undefined);
    throw error;
  }

  return { url, drop };
}
