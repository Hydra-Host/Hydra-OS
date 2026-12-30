import { readFileSync } from 'node:fs';
import type { PrismaClient } from '../index.js';

export const PG_UNIQUE_VIOLATION = '23505';
export const PG_CHECK_VIOLATION = '23514';
export const PG_INSUFFICIENT_PRIVILEGE = '42501';

export function rec(v: unknown): Record<string, unknown> {
  return typeof v === 'object' && v !== null ? { ...v } : {};
}

export function extractPgErrorCode(error: unknown): string | null {
  const errObj = rec(error);
  const cause = rec(errObj.cause);
  return typeof cause.code === 'string' ? cause.code : typeof errObj.code === 'string' ? errObj.code : null;
}

class Rollback extends Error {}

export type Tx = Parameters<Parameters<PrismaClient['$transaction']>[0]>[0];

/** Runs `body` in a transaction that is always rolled back, and returns what it produced. */
export async function rolledBack<T = void>(
  prisma: PrismaClient,
  body: (tx: Tx) => Promise<T>,
  options?: { timeout?: number },
): Promise<T> {
  let result: T | undefined;
  await prisma
    .$transaction(async (tx) => {
      result = await body(tx);
      throw new Rollback();
    }, options)
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return result as T;
}

export const migrationSql = (name: string): string =>
  readFileSync(new URL(`../../prisma/migrations/${name}/migration.sql`, import.meta.url), 'utf8');

/** The statements of a migration's SQL, without its `--` comment lines. */
export const migrationStatements = (sql: string): string[] =>
  sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(';')
    .filter((statement) => statement.trim() !== '');

// CONCURRENTLY can't run in the test's transaction; `prisma migrate deploy` runs it as written.
export const inTransaction = (sql: string): string => sql.replace(' CONCURRENTLY', '');
