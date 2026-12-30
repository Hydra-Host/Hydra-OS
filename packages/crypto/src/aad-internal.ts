// Package-private helpers shared by the AAD builders; never re-export from index.ts.

import { Buffer } from 'node:buffer';

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function assertNonEmptyStrings<F extends object, K extends keyof F & string>(
  fn: string,
  fields: F,
  keys: readonly K[],
): void {
  for (const key of keys) {
    if (!isNonEmptyString(fields[key])) {
      throw new Error(`${fn}.${key} must be a non-empty string`);
    }
  }
}

export function assertKeyGen(fn: string, keyGen: unknown): void {
  if (typeof keyGen !== 'number' || !Number.isInteger(keyGen) || keyGen < 0) {
    throw new Error(`${fn}.keyGen must be a non-negative integer`);
  }
}

/** The canonical AAD form: flat snake_case record, keys sorted, JSON, UTF-8 bytes. */
export function serializeAadFlat(flat: Record<string, string | number>): Buffer {
  const sorted: Record<string, string | number> = {};
  for (const key of Object.keys(flat).sort()) {
    const value = flat[key];
    if (value !== undefined) sorted[key] = value;
  }
  return Buffer.from(JSON.stringify(sorted), 'utf8');
}
