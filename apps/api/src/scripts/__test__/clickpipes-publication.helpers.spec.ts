// proves the plan of the ClickPipes publication and its grants, and that the exclude list names real tables.
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  CLICKPIPES_EXCLUDED_TABLES,
  CLICKPIPES_SOURCE,
  type ClickPipesSource,
  type ClickPipesState,
  type Queryable,
  planClickPipesStatements,
  publishedTables,
  quoteIdentifier,
  syncClickPipesPublication,
} from '../clickpipes-publication.helpers';

const SOURCE: ClickPipesSource = {
  publication: 'pipe_publication',
  replicationRole: 'pipe',
  ownerRole: 'owner',
  schema: 'public',
  excludedTables: ['Secret'],
};

const table = (name: string): { name: string; ident: string } => ({ name, ident: `public."${name}"` });

const owned = (tables: string[]): ClickPipesState['publication'] => ({
  owner: 'owner',
  ownerRoleCanAlter: true,
  allTables: false,
  tables,
});

function prismaTables(): Set<string> {
  const dir = resolve(__dirname, '../../../../../packages/database/prisma/models');
  const tables = new Set<string>();
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.prisma'))) {
    for (const model of readFileSync(join(dir, file), 'utf8').matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
      const mapped = /@@map\("([^"]+)"\)/.exec(model[2] ?? '');
      tables.add(mapped?.[1] ?? model[1] ?? '');
    }
  }
  return tables;
}

describe('CLICKPIPES_EXCLUDED_TABLES', () => {
  it('names each table one time, with a reason', () => {
    const names = CLICKPIPES_EXCLUDED_TABLES.map((entry) => entry.table);
    expect(new Set(names).size).toBe(names.length);
    for (const entry of CLICKPIPES_EXCLUDED_TABLES) {
      expect(entry.reason).not.toBe('');
    }
    expect(CLICKPIPES_SOURCE.excludedTables).toEqual(names);
  });

  it('names only tables of the Prisma schema and the Prisma bookkeeping table', () => {
    const known = prismaTables();
    known.add('_prisma_migrations');
    expect(known.size).toBeGreaterThan(100);
    expect(CLICKPIPES_SOURCE.excludedTables.filter((name) => !known.has(name))).toEqual([]);
  });

  it('excludes the three tables of the secret reveal audit', () => {
    expect(CLICKPIPES_SOURCE.excludedTables).toEqual(
      expect.arrayContaining(['ZoneEnrollmentGeneration', 'SecretRevealGrant', 'ApiKeyRevocation']),
    );
  });

  it('names the publication of the hydraos pipe and the replication user that thor-db makes for boss', () => {
    expect(CLICKPIPES_SOURCE.publication).toBe('clickhouse_publication');
    expect(CLICKPIPES_SOURCE.replicationRole).toBe('boss_replicate');
    expect(CLICKPIPES_SOURCE.ownerRole).toBe('boss_admin');
  });
});

describe('publishedTables', () => {
  it('drops the excluded tables and sorts the rest', () => {
    expect(publishedTables([table('b'), table('Secret'), table('a')], ['Secret'])).toEqual([
      'public."a"',
      'public."b"',
    ]);
  });
});

describe('quoteIdentifier', () => {
  it('doubles a quote inside the name', () => {
    expect(quoteIdentifier('a"b')).toBe('"a""b"');
  });
});

describe('planClickPipesStatements', () => {
  const tables = [table('A'), table('B'), table('Secret')];

  it('creates the publication and grants when nothing exists', () => {
    expect(planClickPipesStatements({ tables, publication: null, grantedTables: [] }, SOURCE)).toEqual([
      'CREATE PUBLICATION "pipe_publication" FOR TABLE public."A", public."B"',
      'GRANT SELECT ON TABLE public."A", public."B" TO "pipe"',
    ]);
  });

  it('plans no statement for an equal state', () => {
    const state = {
      tables,
      publication: owned(['public."B"', 'public."A"']),
      grantedTables: ['public."A"', 'public."B"'],
    };
    expect(planClickPipesStatements(state, SOURCE)).toEqual([]);
  });

  it('sets the table list and grants only the new table when a table is added', () => {
    const state = { tables, publication: owned(['public."A"']), grantedTables: ['public."A"'] };
    expect(planClickPipesStatements(state, SOURCE)).toEqual([
      'ALTER PUBLICATION "pipe_publication" SET TABLE public."A", public."B"',
      'GRANT SELECT ON TABLE public."B" TO "pipe"',
    ]);
  });

  it('takes a table that joined the exclude list out of the publication and revokes its grant', () => {
    const state = {
      tables,
      publication: owned(['public."A"', 'public."B"', 'public."Secret"']),
      grantedTables: ['public."A"', 'public."B"', 'public."Secret"'],
    };
    expect(planClickPipesStatements(state, SOURCE)).toEqual([
      'ALTER PUBLICATION "pipe_publication" SET TABLE public."A", public."B"',
      'REVOKE SELECT ON TABLE public."Secret" FROM "pipe"',
    ]);
  });

  it('drops the last tables with DROP TABLE, because SET TABLE takes no empty list', () => {
    const state = { tables: [table('Secret')], publication: owned(['public."Secret"']), grantedTables: [] };
    expect(planClickPipesStatements(state, SOURCE)).toEqual([
      'ALTER PUBLICATION "pipe_publication" DROP TABLE public."Secret"',
    ]);
  });

  it('names the owner and the hand step when the owner role cannot alter the publication', () => {
    const state = {
      tables,
      publication: {
        owner: 'avnadmin',
        ownerRoleCanAlter: false,
        allTables: false,
        tables: ['public."A"', 'public."B"'],
      },
      grantedTables: ['public."A"', 'public."B"'],
    };
    expect(() => planClickPipesStatements(state, SOURCE)).toThrow(
      'belongs to the role avnadmin, and the role owner cannot alter it. A person runs this statement one time ' +
        'in this environment, as avnadmin, and then starts the job again: ' +
        'ALTER PUBLICATION "pipe_publication" OWNER TO "owner";',
    );
  });

  it('refuses a publication of all tables', () => {
    const state = {
      tables,
      publication: { owner: 'owner', ownerRoleCanAlter: true, allTables: true, tables: [] },
      grantedTables: [],
    };
    expect(() => planClickPipesStatements(state, SOURCE)).toThrow('is FOR ALL TABLES');
  });
});

describe('syncClickPipesPublication', () => {
  const ROLE_QUERY = 'SELECT true AS found FROM pg_catalog.pg_roles WHERE rolname = $1';

  async function runWithRoles(roles: string[]): Promise<{ texts: string[]; logs: string[] }> {
    const texts: string[] = [];
    const logs: string[] = [];
    const client: Queryable = {
      query: (text, values) => {
        texts.push(text);
        const found = text === ROLE_QUERY && roles.some((role) => role === values?.[0]);
        return Promise.resolve({ rows: [], rowCount: found ? 1 : 0 });
      },
    };
    await syncClickPipesPublication(client, (message) => logs.push(message), SOURCE);
    return { texts, logs };
  }

  it('logs one line and opens no transaction when the replication role does not exist', async () => {
    const { texts, logs } = await runWithRoles(['owner']);

    expect(texts).toEqual([ROLE_QUERY]);
    expect(logs).toEqual(['the role pipe does not exist here, so no ClickPipes publication is kept']);
  });

  it('logs one line and sets no role when the owner role does not exist', async () => {
    const { texts, logs } = await runWithRoles(['pipe']);

    expect(texts).toEqual([ROLE_QUERY, ROLE_QUERY]);
    expect(logs).toEqual(['the role owner does not exist here, so no ClickPipes publication is kept']);
  });
});
