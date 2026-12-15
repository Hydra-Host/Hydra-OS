import type { Logger } from '@nestjs/common';
import { z } from 'zod';

/** A plugin_netris table that maps a core record to the id of the Netris object it uses. */
export interface NetrisIdMapping {
  table: string;
  keyColumns: readonly string[];
  idColumn: string;
}

interface RawSqlClient {
  $queryRawUnsafe(sql: string, ...values: unknown[]): PromiseLike<unknown>;
  $executeRawUnsafe(sql: string, ...values: unknown[]): PromiseLike<number>;
}

const StoredIdSchema = z.object({ netrisId: z.number() });

function insertSql(mapping: NetrisIdMapping): string {
  const columns = [...mapping.keyColumns, mapping.idColumn];
  const placeholders = columns.map((_, index) => `$${index + 1}`);
  return (
    `INSERT INTO ${mapping.table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')}) ` +
    `ON CONFLICT (${mapping.keyColumns.join(', ')})`
  );
}

export async function storedNetrisId(
  db: RawSqlClient,
  mapping: NetrisIdMapping,
  key: readonly string[],
): Promise<number | null> {
  const where = mapping.keyColumns.map((column, index) => `${column} = $${index + 1}`).join(' AND ');
  const rows = await db.$queryRawUnsafe(
    `SELECT ${mapping.idColumn} AS "netrisId" FROM ${mapping.table} WHERE ${where}`,
    ...key,
  );
  return z.array(StoredIdSchema).parse(rows)[0]?.netrisId ?? null;
}

// DO NOTHING: a row written since the read (a backfill, a concurrent resolve) wins over the name match.
export async function recordNetrisId(
  db: RawSqlClient,
  mapping: NetrisIdMapping,
  key: readonly string[],
  netrisId: number,
): Promise<void> {
  await db.$executeRawUnsafe(`${insertSql(mapping)} DO NOTHING`, ...key, netrisId);
}

/** Stores the id for the key, replacing the one already there. The table must have an `updated_at` column. */
export async function replaceNetrisId(
  db: RawSqlClient,
  mapping: NetrisIdMapping,
  key: readonly string[],
  netrisId: number,
): Promise<void> {
  await db.$executeRawUnsafe(
    `${insertSql(mapping)} DO UPDATE SET ${mapping.idColumn} = EXCLUDED.${mapping.idColumn}, updated_at = now()`,
    ...key,
    netrisId,
  );
}

export async function deleteNetrisId(
  db: RawSqlClient,
  mapping: NetrisIdMapping,
  key: readonly string[],
): Promise<void> {
  const where = mapping.keyColumns.map((column, index) => `${column} = $${index + 1}`).join(' AND ');
  await db.$executeRawUnsafe(`DELETE FROM ${mapping.table} WHERE ${where}`, ...key);
}

/** Finds a Netris object by its stored id, or by `fallbackName` when no id is stored, and then stores the id found. */
export async function resolveByStoredNetrisId<T extends { id: number; name: string }>(
  db: RawSqlClient,
  mapping: NetrisIdMapping,
  lookup: {
    key: readonly string[];
    kind: string;
    owner: string;
    list: () => Promise<T[]>;
    fallbackName: () => string | Promise<string>;
    logger: Logger;
  },
): Promise<T> {
  const { key, kind, owner } = lookup;
  const [storedId, candidates] = await Promise.all([storedNetrisId(db, mapping, key), lookup.list()]);
  if (storedId !== null) {
    const stored = candidates.find((candidate) => candidate.id === storedId);
    // No fall-through to the name: a stale id means the mapping is wrong, and a same-named object may be another one.
    if (!stored) throw new Error(`Netris ${kind} ${storedId} mapped to ${owner} not found`);
    return stored;
  }
  const name = await lookup.fallbackName();
  const match = candidates.find((candidate) => candidate.name === name);
  if (!match) throw new Error(`No Netris ${kind} "${name}" for ${owner}`);
  await recordNetrisId(db, mapping, key, match.id);
  lookup.logger.log(`Netris ${kind} ${match.id} ("${match.name}") matched by name for ${owner}`);
  return match;
}
