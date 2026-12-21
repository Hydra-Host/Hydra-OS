import { API_KEY_MAX_EXPIRES_IN_DAYS, API_KEY_MIN_EXPIRES_IN_MILLISECONDS } from '@repo/api-client';

export const STAFF_API_KEY_MAX_DAYS_ENV = 'HYDRAOS_STAFF_API_KEY_MAX_DAYS';
export const STAFF_API_KEY_DEFAULT_MAX_DAYS = 90;
export const STAFF_API_KEY_BACKFILL_DAYS = 14;

const DAY_MS = 86_400_000;

export type StaffApiKeyExpiry = { ok: true; expiresInMs: number } | { ok: false; message: string };

export function staffApiKeyMaxDays(env: Readonly<Record<string, string | undefined>>): number {
  const raw = env[STAFF_API_KEY_MAX_DAYS_ENV];
  if (raw === undefined || raw === '') return STAFF_API_KEY_DEFAULT_MAX_DAYS;
  const days = Number(raw);
  if (!/^\d+$/.test(raw) || days < 1 || days > API_KEY_MAX_EXPIRES_IN_DAYS) {
    throw new Error(`${STAFF_API_KEY_MAX_DAYS_ENV} must be a whole number from 1 to ${API_KEY_MAX_EXPIRES_IN_DAYS}`);
  }
  return days;
}

export function checkStaffApiKeyExpiresIn(expiresInMs: number | undefined, maxDays: number): StaffApiKeyExpiry {
  if (expiresInMs === undefined) return { ok: false, message: 'A staff API key needs an expiration' };
  if (
    !Number.isInteger(expiresInMs) ||
    expiresInMs < API_KEY_MIN_EXPIRES_IN_MILLISECONDS ||
    expiresInMs > maxDays * DAY_MS
  ) {
    return { ok: false, message: `A staff API key expires in 1 to ${maxDays} days` };
  }
  return { ok: true, expiresInMs };
}
