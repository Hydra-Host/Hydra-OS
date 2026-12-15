// Proves the thor-db login form of each nomad template: one path per job file, one URL form per client.
import { isRecord } from '@repo/utils';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { hasTemplate, readTemplate } from './env-template-test-helpers';

const CA_FILE = '{{ env "NOMAD_SECRETS_DIR" }}/{{ env "NOMAD_META_database_ca_file" }}';
const LOGIN = '{{ .Data.username | urlquery }}:{{ .Data.password | urlquery }}';
const DIRECT = '{{ $db.host }}:{{ $db.port }}/{{ $db.database }}';
const POOL = '{{ $db.pgbouncer_host }}:{{ $db.pgbouncer_port }}/{{ $db.pool }}';
const VERIFY_FULL = `sslmode=verify-full&sslrootcert=${CA_FILE}`;
const RECORD_READ = '{{ with secret (env "NOMAD_META_database_record_path") }}{{ $db := .Data.data }}';
const LOGIN_READ = '{{ with secret (env "NOMAD_META_database_login_path") }}';

const JOBS = [
  { spec: 'hub.hcl', app: 'boss', templates: ['brokkr.env.tpl'] },
  { spec: 'db-migrate.hcl', app: 'boss', templates: ['db-migrate.env.tpl'] },
  { spec: 'release-backup.hcl', app: 'boss', templates: ['release-backup.env.tpl'] },
  { spec: 'connect-migrate.hcl', app: 'connect', templates: ['connect-migrate.env.tpl'] },
];
const ENV_TEMPLATES = JOBS.flatMap((job) => job.templates);

const startupParameters = (client: Client) => {
  const read: unknown = Reflect.get(client, 'getStartupConf');
  if (typeof read !== 'function') throw new Error('pg has no getStartupConf');
  const conf: unknown = read.call(client);
  if (!isRecord(conf)) throw new Error('pg gave no startup parameters');
  return Object.keys(conf).sort();
};
const assignments = (text: string, key: string) =>
  [...text.matchAll(new RegExp(`^\\s*${key}\\s*=\\s*(.+)$`, 'gm'))].map((match) => match[1]);
const urlOf = (template: string, key: string) => {
  const lines = readTemplate(template)
    .split('\n')
    .filter((line) => line.startsWith(`${key}=`));
  expect(lines, `${key} in ${template}`).toHaveLength(1);
  return lines[0].slice(key.length + 1);
};

describe.skipIf(!hasTemplate('hub.hcl'))('thor-db login form of the nomad templates', () => {
  const workdir = mkdtempSync(join(tmpdir(), 'db-login-form-'));
  afterAll(() => rmSync(workdir, { recursive: true, force: true }));

  it.each(JOBS)('names the record and the static login one time in $spec', ({ spec, app }) => {
    const text = readTemplate(spec);
    expect(assignments(text, 'database_record_path')).toEqual([
      `"etc/data/record/thor-db/databases/${app}"`,
      'local.database_record_path',
    ]);
    expect(assignments(text, 'database_login_path')).toEqual([
      `"aiven/thor-postgresql/static-creds/${app}-rw"`,
      'local.database_login_path',
    ]);
    expect(text).not.toMatch(/etc\/data\/(boss|connect)\/database/);
  });

  it.each(ENV_TEMPLATES)('reads the record and the login through the job meta in %s', (template) => {
    const text = readTemplate(template);
    expect(text).toContain(`${RECORD_READ}\n${LOGIN_READ}\n`);
    expect(text).not.toContain('static-creds');
    expect(text).not.toMatch(/etc\/data\/(record\/thor-db|boss\/database|connect\/database)/);
  });

  it('gives the hub the pool and the direct connection with verify-full', () => {
    expect(urlOf('brokkr.env.tpl', 'PGBOUNCER_CONNECTION_STRING')).toBe(
      `postgresql://${LOGIN}@${POOL}?${VERIFY_FULL}&application_name=boss`,
    );
    expect(urlOf('brokkr.env.tpl', 'DATABASE_URL')).toBe(
      `postgresql://${LOGIN}@${DIRECT}?${VERIFY_FULL}&application_name=boss`,
    );
  });

  it('gives the release backup the direct connection with verify-full', () => {
    expect(urlOf('release-backup.env.tpl', 'DATABASE_URL')).toBe(
      `postgresql://${LOGIN}@${DIRECT}?${VERIFY_FULL}&application_name=boss-release-backup`,
    );
  });

  it('gives each migration job the direct connection in the Prisma form with the CA of the record', () => {
    expect(urlOf('db-migrate.env.tpl', 'DATABASE_URL')).toBe(
      `postgresql://${LOGIN}@${DIRECT}?sslmode=require&sslaccept=strict&sslrootcert=${CA_FILE}&application_name=boss-db-migrate`,
    );
    expect(urlOf('connect-migrate.env.tpl', 'DATABASE_URL')).toBe(
      `postgresql://${LOGIN}@${DIRECT}?sslmode=require&sslaccept=strict&application_name=connect-migrate`,
    );
    for (const template of ['db-migrate.env.tpl', 'connect-migrate.env.tpl']) {
      expect(urlOf(template, 'SSL_CERT_FILE')).toBe(CA_FILE);
    }
  });

  it.each(JOBS)('renders the CA of the record from the one template in $spec', ({ spec }) => {
    const text = readTemplate(spec);
    const reads = [
      ...text.matchAll(
        /^\s*data\s*= (.+)\n\s*destination = "\$\{NOMAD_SECRETS_DIR\}\/\$\{local\.database_ca_file\}"$/gm,
      ),
    ].map((match) => match[1]);
    expect(reads.length).toBeGreaterThan(0);
    for (const read of reads) {
      expect(read).toBe('file("nomad/thor-db-ca.tpl")');
    }
  });

  it('reads the CA of the record through the job meta', () => {
    expect(readTemplate('thor-db-ca.tpl')).toBe(
      '{{ with secret (env "NOMAD_META_database_record_path") }}{{ .Data.data.ca_cert }}{{ end }}\n',
    );
  });

  it('gives the nightly backup pack the login and the record of the hub', () => {
    const pack = readTemplate('backup.vars.hcl');
    const hub = readTemplate('hub.hcl');
    expect(assignments(pack, 'db_creds_path')).toEqual([assignments(hub, 'database_login_path')[0]]);
    expect(assignments(pack, 'db_record_path')).toEqual([assignments(hub, 'database_record_path')[0]]);
  });

  it('sends no Prisma parameter to the server from the pg client of migrate-with-lock', () => {
    const ca = join(workdir, 'thor-db-ca.pem');
    writeFileSync(ca, 'ca of the test');
    const connectionString = urlOf('db-migrate.env.tpl', 'DATABASE_URL')
      .replace(LOGIN, 'boss_rw:secret')
      .replace(DIRECT, 'thor-db.example:5432/boss')
      .replace(CA_FILE, ca);
    const client = new Client({ connectionString });

    expect(connectionString).not.toContain('{{');
    expect(startupParameters(client)).toEqual(['application_name', 'database', 'user']);
    expect(client.ssl).toEqual({ ca: 'ca of the test' });
    expect(client.host).toBe('thor-db.example');
  });
});
