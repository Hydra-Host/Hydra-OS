import { MIN_EXACT_SECRET_CHARS, maskKnownSecrets } from '@repo/utils';

const SENSITIVE_KEY = /^(password|newpassword|oldpassword|token|secret|passphrase)$/i;
const MASK = '********';

export function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? MASK : redactSensitive(val);
    }
    return out;
  }
  return value;
}

function stringLeaves(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringLeaves);
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(stringLeaves);
  return [];
}

/** The string values a request body carries under a sensitive key, at any depth. */
export function sensitiveValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(sensitiveValues);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, val]) =>
    SENSITIVE_KEY.test(key) ? stringLeaves(val) : sensitiveValues(val),
  );
}

function jsonEscaped(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

/** Masks each secret wherever it occurs in a log line, also in the escaped forms of a JSON echo. */
export function maskSecretValues(text: string, secrets: readonly string[]): string {
  const needles = new Set<string>();
  for (const secret of secrets) {
    if (secret.length < MIN_EXACT_SECRET_CHARS) continue;
    const escaped = jsonEscaped(secret);
    needles.add(secret).add(escaped).add(jsonEscaped(escaped));
  }
  return maskKnownSecrets(text, needles, MASK);
}
