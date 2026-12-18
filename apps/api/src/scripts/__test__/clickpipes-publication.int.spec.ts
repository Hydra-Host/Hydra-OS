// proves the ClickPipes publication step on a real Postgres: create, no change, add, exclude, and a foreign owner.
// needs a Postgres login that can create roles (DATABASE_URL or E2E_DATABASE_SERVER_URL), else starts one in Docker.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createFreshDatabase, type FreshDatabase } from '../../__test__/fresh-database';
import { type ClickPipesSource, syncClickPipesPublication } from '../clickpipes-publication.helpers';

describe.sequential('syncClickPipesPublication (integration)', () => {
  const suffix = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const source: ClickPipesSource = {
    publication: `pipe_publication_${suffix}`,
    replicationRole: `pipe_${suffix}`,
    ownerRole: `pipe_owner_${suffix}`,
    schema: `pipe_${suffix}`,
    excludedTables: ['Secret'],
  };
  const stranger = `pipe_stranger_${suffix}`;
  let database: FreshDatabase;
  let client: pg.Client;
  let logs: string[];

  const sync = async (): Promise<string[]> => {
    logs = [];
    await syncClickPipesPublication(client, (message) => logs.push(message), source);
    return logs;
  };

  const asOwner = async (statement: string): Promise<void> => {
    await client.query(`SET ROLE "${source.ownerRole}"`);
    try {
      await client.query(statement);
    } finally {
      await client.query('RESET ROLE');
    }
  };

  const published = async (): Promise<string[]> => {
    const result = await client.query<{ name: string }>(
      `SELECT c.relname::text AS name
         FROM pg_publication p
         JOIN pg_publication_rel pr ON pr.prpubid = p.oid
         JOIN pg_class c ON c.oid = pr.prrelid
        WHERE p.pubname = $1
        ORDER BY 1`,
      [source.publication],
    );
    return result.rows.map((row) => row.name);
  };

  const readable = async (name: string): Promise<boolean> => {
    const result = await client.query<{ readable: boolean }>(
      'SELECT has_table_privilege($1, $2, $3) AS readable',
      [source.replicationRole, `"${source.schema}"."${name}"`, 'SELECT'],
    );
    return result.rows[0]?.readable === true;
  };

  beforeAll(async () => {
    database = await createFreshDatabase('hydraos_clickpipes');
    client = new pg.Client({ connectionString: database.url });
    await client.connect();
    await client.query(`CREATE ROLE "${source.ownerRole}"`);
    await client.query(`CREATE ROLE "${stranger}"`);
    const name = new URL(database.url).pathname.slice(1);
    await client.query(`GRANT CREATE ON DATABASE "${name}" TO "${source.ownerRole}", "${stranger}"`);
    await client.query(`CREATE SCHEMA "${source.schema}" AUTHORIZATION "${source.ownerRole}"`);
    await asOwner(`CREATE TABLE "${source.schema}"."Device" (id int PRIMARY KEY)`);
    await asOwner(`CREATE TABLE "${source.schema}"."Secret" (id int PRIMARY KEY)`);
  }, 180_000);

  afterAll(async () => {
    await client?.query(`DROP PUBLICATION IF EXISTS "${source.publication}"`).catch(() => undefined);
    await client?.query(`DROP SCHEMA IF EXISTS "${source.schema}" CASCADE`).catch(() => undefined);
    await client?.end().catch(() => undefined);
    await database?.drop();
    const server = new URL(database.url);
    server.pathname = '/postgres';
    const cleanup = new pg.Client({ connectionString: server.toString() });
    await cleanup.connect();
    try {
      for (const role of [source.replicationRole, source.ownerRole, stranger]) {
        await cleanup.query(`DROP ROLE IF EXISTS "${role}"`);
      }
    } finally {
      await cleanup.end();
    }
  }, 60_000);

  it('skips with one line while the replication role does not exist', async () => {
    expect(await sync()).toEqual([
      `the role ${source.replicationRole} does not exist here, so no ClickPipes publication is kept`,
    ]);
    expect(await published()).toEqual([]);
  });

  it('creates the publication for the tables outside the exclude list and grants SELECT on them', async () => {
    await client.query(`CREATE ROLE "${source.replicationRole}"`);

    expect(await sync()).toHaveLength(2);

    expect(await published()).toEqual(['Device']);
    expect(await readable('Device')).toBe(true);
    expect(await readable('Secret')).toBe(false);
  });

  it('runs no statement when the state is current, and keeps the session role', async () => {
    expect(await sync()).toEqual([
      `ClickPipes source: the publication ${source.publication} and the grants are current`,
    ]);
    const role = await client.query<{ role: string }>('SELECT current_user::text AS role');
    expect(role.rows[0]?.role).not.toBe(source.ownerRole);
  });

  it('adds a new table to the publication and to the grants', async () => {
    await asOwner(`CREATE TABLE "${source.schema}"."Zone" (id int PRIMARY KEY)`);

    await sync();

    expect(await published()).toEqual(['Device', 'Zone']);
    expect(await readable('Zone')).toBe(true);
  });

  it('takes a table that joined the exclude list out of the publication and revokes its grant', async () => {
    logs = [];
    await syncClickPipesPublication(client, (message) => logs.push(message), {
      ...source,
      excludedTables: ['Secret', 'Zone'],
    });

    expect(await published()).toEqual(['Device']);
    expect(await readable('Zone')).toBe(false);
    expect(await readable('Device')).toBe(true);
  });

  it('fails and changes nothing when the owner role is not a member of the owner of the publication', async () => {
    await client.query(`ALTER PUBLICATION "${source.publication}" OWNER TO "${stranger}"`);

    await expect(sync()).rejects.toThrow(
      `belongs to the role ${stranger}, and the role ${source.ownerRole} cannot alter it`,
    );

    expect(await published()).toEqual(['Device']);
    expect(await readable('Zone')).toBe(false);
  });
});
