import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';

const FALLBACK_VERSION = '0.0.0-dev';

// HYDRAOS_VERSION is set from the image's VERSION build arg (apps/api/Dockerfile).
function resolveApiVersion(): string {
  const env = process.env.HYDRAOS_VERSION?.trim();
  if (env) return env;
  try {
    const raw: unknown = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf-8'));
    const parsed = z.object({ version: z.string().min(1) }).safeParse(raw);
    if (parsed.success) return parsed.data.version;
  } catch {
    // Unreadable package.json falls through to the dev version.
  }
  return FALLBACK_VERSION;
}

export const API_VERSION = resolveApiVersion();

export const MAX_INTERRUPTIBLE_NOTICE_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;
