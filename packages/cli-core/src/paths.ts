import { envFallback } from '@repo/utils/env-fallback';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { getErrorMessage } from './output.js';

const ActiveEnvSchema = z.object({ activeEnv: z.string() }).partial();

let configDir: string | undefined;

export function getConfigDir(): string {
  configDir ??= resolveConfigDir();
  return configDir;
}

/** Copies the legacy folder once, never changing it; a failed copy keeps the user on the legacy folder. */
function resolveConfigDir(): string {
  const newDir = join(homedir(), '.config', 'hydraos');
  const legacyDir = join(homedir(), '.config', 'brokkr');
  if (existsSync(newDir) || !existsSync(legacyDir)) return newDir;
  const staging = `${newDir}.tmp-${process.pid}`;
  try {
    mkdirSync(staging, { mode: 0o700 });
    for (const entry of readdirSync(legacyDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      writeFileSync(join(staging, entry.name), readFileSync(join(legacyDir, entry.name)), { mode: 0o600 });
    }
    // The rename publishes the copy whole: a half-copied folder must never count as the new folder.
    renameSync(staging, newDir);
    return newDir;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    // Another CLI process may have finished the same copy first.
    if (existsSync(newDir)) return newDir;
    console.error(`Could not copy ${legacyDir} to ${newDir} (${getErrorMessage(error)}); still using ${legacyDir}`);
    return legacyDir;
  }
}

export function ensureConfigDir(): void {
  mkdirSync(getConfigDir(), { recursive: true, mode: 0o700 });
}

export function validateEnvName(name: string): string {
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw new Error(`Invalid environment name: "${name}". Must be alphanumeric, hyphens, or underscores.`);
  }
  return name;
}

export function getConfigFile(): string {
  return join(getConfigDir(), 'config.json');
}

// npm builds bake process.env.HYDRAOS_DEFAULT_ENV, so it is read by name before the fallback.
export function getDefaultEnvName(): string {
  return (
    process.env.HYDRAOS_DEFAULT_ENV || envFallback('HYDRAOS_DEFAULT_ENV', 'BROKKR_DEFAULT_ENV', process.env) || 'local'
  );
}

export function getActiveEnvName(): string {
  const fallback = getDefaultEnvName();
  const configFile = getConfigFile();
  try {
    if (!existsSync(configFile)) return validateEnvName(fallback);
    const parsed = ActiveEnvSchema.parse(JSON.parse(readFileSync(configFile, 'utf-8')));
    return validateEnvName(parsed.activeEnv ?? fallback);
  } catch {
    return 'local';
  }
}
