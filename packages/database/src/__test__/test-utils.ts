import type { PrismaClient } from '../index.js';

export const PG_UNIQUE_VIOLATION = '23505';
export const PG_CHECK_VIOLATION = '23514';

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
