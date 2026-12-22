export interface ExcludedTable {
  table: string;
  reason: string;
}

// A publication sends whole rows. A table that holds a token, a hash, a key, a password, a secret or a
// session goes on this list in the change that adds the table.
export const CLICKPIPES_EXCLUDED_TABLES: readonly ExcludedTable[] = [
  { table: 'DeviceSecret', reason: 'sealed device secrets (ciphertext)' },
  { table: 'DeviceSecretAuditEvent', reason: 'device secret audit payloads' },
  { table: 'DeviceToken', reason: 'device token hashes' },
  { table: 'DeviceTokenAuditEvent', reason: 'device token audit payloads' },
  { table: 'ZoneRegistrationToken', reason: 'zone registration token hashes' },
  { table: 'ZoneSecret', reason: 'sealed zone secrets (ciphertext)' },
  { table: 'ZoneRedisCredential', reason: 'Redis password hashes' },
  { table: 'ZoneBridgeSetup', reason: 'encrypted Vault secret id, passwords, SSH private key' },
  { table: 'ZoneEnrollment', reason: 'zone private-key backup (bridgeCryptoBlob, classification: secret)' },
  { table: 'ZoneEnrollmentGeneration', reason: 'superseded zone public keys' },
  { table: 'SecretRevealGrant', reason: 'bulk reveal reasons and staff identities' },
  { table: 'ZoneMonitoring', reason: 'Json addendum can carry inline scrape credentials' },
  { table: 'BridgeAgentToken', reason: 'bridge agent token hashes' },
  { table: 'BridgeAgentTokenAuditEvent', reason: 'bridge agent token audit payloads' },
  { table: 'SshCaKey', reason: 'wrapped SSH CA private keys' },
  { table: 'SshKeys', reason: 'user SSH keys' },
  { table: 'Account', reason: 'OAuth access, refresh and id tokens, password hashes' },
  { table: 'Session', reason: 'session tokens' },
  { table: 'TwoFactor', reason: 'TOTP secrets, backup codes' },
  { table: 'Verification', reason: 'verification values' },
  { table: 'UserEmailVerificationCode', reason: 'email verification codes' },
  { table: 'SsoProvider', reason: 'OIDC and SAML config, domain verification tokens' },
  { table: 'apikey', reason: 'API keys' },
  { table: 'ApiKeyRevocation', reason: 'deleted API key prefixes and scope text' },
  { table: 'OrganizationApiKey', reason: 'organization API key values' },
  { table: 'Webhook', reason: 'webhook signing secrets' },
  { table: 'WebhookDelivery', reason: 'webhook payloads and third-party response bodies' },
  { table: 'CloudInitTemplate', reason: 'user cloud-init content' },
  { table: 'plugin_config_revisions', reason: 'applied plugin config documents: setting values can carry credentials' },
  { table: 'plugin_config_pending', reason: 'pending plugin config edits: setting values can carry credentials' },
  {
    table: 'StorefrontSettings',
    reason: 'no primary key: a published table without a replica identity rejects UPDATE and DELETE',
  },
  { table: '_prisma_migrations', reason: 'Prisma migration bookkeeping' },
  { table: '_brokkr_plugin_migrations', reason: 'plugin migration bookkeeping' },
];

export interface ClickPipesSource {
  publication: string;
  replicationRole: string;
  ownerRole: string;
  schema: string;
  excludedTables: readonly string[];
}

// thor-db names the one replication user of a database <database>_replicate (its rule replication_user).
const THOR_DB_DATABASE = 'boss';

export const CLICKPIPES_SOURCE: ClickPipesSource = {
  publication: 'clickhouse_publication',
  replicationRole: `${THOR_DB_DATABASE}_replicate`,
  ownerRole: 'boss_admin',
  schema: 'public',
  excludedTables: CLICKPIPES_EXCLUDED_TABLES.map((entry) => entry.table),
};

export type SourceTable = { name: string; ident: string };

export interface ClickPipesState {
  tables: readonly SourceTable[];
  publication: { owner: string; ownerRoleCanAlter: boolean; allTables: boolean; tables: readonly string[] } | null;
  grantedTables: readonly string[];
}

export interface Queryable {
  query<Row extends Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function publishedTables(tables: readonly SourceTable[], excludedTables: readonly string[]): string[] {
  const excluded = new Set(excludedTables);
  return tables
    .filter((table) => !excluded.has(table.name))
    .map((table) => table.ident)
    .sort();
}

function without(list: readonly string[], other: readonly string[]): string[] {
  const dropped = new Set(other);
  return list.filter((entry) => !dropped.has(entry));
}

export function planClickPipesStatements(state: ClickPipesState, source: ClickPipesSource): string[] {
  const publication = quoteIdentifier(source.publication);
  const role = quoteIdentifier(source.replicationRole);
  const wanted = publishedTables(state.tables, source.excludedTables);
  const statements: string[] = [];

  if (state.publication === null) {
    statements.push(
      wanted.length === 0
        ? `CREATE PUBLICATION ${publication}`
        : `CREATE PUBLICATION ${publication} FOR TABLE ${wanted.join(', ')}`,
    );
  } else {
    if (state.publication.allTables) {
      throw new Error(
        `the publication ${source.publication} is FOR ALL TABLES, so it also sends the excluded tables. ` +
          `A person drops it or gives it a table list before this job runs again`,
      );
    }
    if (!state.publication.ownerRoleCanAlter) {
      throw new Error(
        `the publication ${source.publication} belongs to the role ${state.publication.owner}, ` +
          `and the role ${source.ownerRole} cannot alter it. A person runs this statement one time in this ` +
          `environment, as ${state.publication.owner}, and then starts the job again: ` +
          `ALTER PUBLICATION ${publication} OWNER TO ${quoteIdentifier(source.ownerRole)};`,
      );
    }
    const added = without(wanted, state.publication.tables);
    const removed = without(state.publication.tables, wanted);
    if (wanted.length === 0 && removed.length > 0) {
      statements.push(`ALTER PUBLICATION ${publication} DROP TABLE ${removed.join(', ')}`);
    } else if (added.length > 0 || removed.length > 0) {
      statements.push(`ALTER PUBLICATION ${publication} SET TABLE ${wanted.join(', ')}`);
    }
  }

  const toGrant = without(wanted, state.grantedTables);
  const toRevoke = without(state.grantedTables, wanted);
  if (toGrant.length > 0) statements.push(`GRANT SELECT ON TABLE ${toGrant.join(', ')} TO ${role}`);
  if (toRevoke.length > 0) statements.push(`REVOKE SELECT ON TABLE ${toRevoke.join(', ')} FROM ${role}`);
  return statements;
}

async function roleExists(client: Queryable, role: string): Promise<boolean> {
  const result = await client.query<{ found: boolean }>(
    'SELECT true AS found FROM pg_catalog.pg_roles WHERE rolname = $1',
    [role],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function readClickPipesState(client: Queryable, source: ClickPipesSource): Promise<ClickPipesState> {
  const tables = await client.query<SourceTable>(
    `SELECT tablename::text AS name, format('%I.%I', schemaname, tablename) AS ident
       FROM pg_catalog.pg_tables
      WHERE schemaname = $1
      ORDER BY 1`,
    [source.schema],
  );
  const publication = await client.query<{ owner: string; can_alter: boolean; all_tables: boolean }>(
    `SELECT r.rolname::text AS owner,
            pg_catalog.pg_has_role(current_user, p.pubowner, 'USAGE') AS can_alter,
            p.puballtables AS all_tables
       FROM pg_catalog.pg_publication p
       JOIN pg_catalog.pg_roles r ON r.oid = p.pubowner
      WHERE p.pubname = $1`,
    [source.publication],
  );
  const members = await client.query<{ ident: string }>(
    `SELECT format('%I.%I', n.nspname, c.relname) AS ident
       FROM pg_catalog.pg_publication p
       JOIN pg_catalog.pg_publication_rel pr ON pr.prpubid = p.oid
       JOIN pg_catalog.pg_class c ON c.oid = pr.prrelid
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE p.pubname = $1
      ORDER BY 1`,
    [source.publication],
  );
  const granted = await client.query<{ ident: string }>(
    `SELECT DISTINCT format('%I.%I', n.nspname, c.relname) AS ident
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) AS acl
       JOIN pg_catalog.pg_roles r ON r.oid = acl.grantee
      WHERE n.nspname = $1
        AND c.relkind IN ('r', 'p')
        AND r.rolname = $2
        AND acl.privilege_type = 'SELECT'
      ORDER BY 1`,
    [source.schema, source.replicationRole],
  );
  const row = publication.rows[0];
  return {
    tables: tables.rows,
    publication:
      row === undefined
        ? null
        : {
            owner: row.owner,
            ownerRoleCanAlter: row.can_alter,
            allTables: row.all_tables,
            tables: members.rows.map((member) => member.ident),
          },
    grantedTables: granted.rows.map((grant) => grant.ident),
  };
}

// Runs at each migration, as Terraform did at each apply: ClickPipes cannot replicate a new table
// until the publication holds it. An equal state runs no statement, so the pipe sees no change.
export async function syncClickPipesPublication(
  client: Queryable,
  log: (message: string) => void,
  source: ClickPipesSource = CLICKPIPES_SOURCE,
): Promise<void> {
  for (const role of [source.replicationRole, source.ownerRole]) {
    if (!(await roleExists(client, role))) {
      log(`the role ${role} does not exist here, so no ClickPipes publication is kept`);
      return;
    }
  }
  await client.query('BEGIN');
  try {
    await client.query(`SET LOCAL ROLE ${quoteIdentifier(source.ownerRole)}`);
    const statements = planClickPipesStatements(await readClickPipesState(client, source), source);
    for (const statement of statements) {
      await client.query(statement);
    }
    if (statements.length > 0) {
      const left = planClickPipesStatements(await readClickPipesState(client, source), source);
      if (left.length > 0) {
        throw new Error(
          `the publication ${source.publication} and the grants of ${source.replicationRole} did not reach ` +
            `the planned state. Statement left: ${left[0]}`,
        );
      }
    }
    await client.query('COMMIT');
    for (const statement of statements) {
      log(`ClickPipes source: ${statement}`);
    }
    if (statements.length === 0) {
      log(`ClickPipes source: the publication ${source.publication} and the grants are current`);
    }
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
