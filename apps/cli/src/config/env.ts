import { cliName } from '@repo/cli-core/cli-name';
import { ensureConfigDir, getConfigFile, getDefaultEnvName, validateEnvName } from '@repo/cli-core/paths';
import { envFallback } from '@repo/utils/env-fallback';
import { isRecord } from '@repo/utils/type-guards';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';

const EnvironmentProfileSchema = z
  .object({
    apiUrl: z.string(),
    connectionMode: z.enum(['http', 'bridge']).optional(),
    apiKey: z.string().optional(),
  })
  .passthrough();

type EnvironmentProfile = z.infer<typeof EnvironmentProfileSchema>;

interface HydraOsConfig {
  activeEnv: string;
  environments: Record<string, EnvironmentProfile>;
}

const DEFAULT_CONFIG: HydraOsConfig = {
  // The browser bundle always runs in bridge mode, which only the `vm` profile describes.
  activeEnv: isBridgeMode() ? 'vm' : getDefaultEnvName(),
  environments: {
    local: { apiUrl: 'http://localhost:3000' },
    brokkr: { apiUrl: 'https://brokkr.hydrahost.com' },
    vm: { apiUrl: '', connectionMode: 'bridge' },
  },
};

let cached: HydraOsConfig | null = null;

export function getConfig(): HydraOsConfig {
  if (cached) return cached;

  if (!existsSync(getConfigFile())) {
    cached = DEFAULT_CONFIG;
    return cached;
  }

  try {
    const parsed: unknown = JSON.parse(readFileSync(getConfigFile(), 'utf-8'));
    if (!isRecord(parsed)) throw new Error('config is not an object');
    const rawEnvironments = isRecord(parsed.environments) ? parsed.environments : {};
    const environments = validProfiles(rawEnvironments);
    const kept = Object.keys(environments).length;
    const activeEnv = z.string().safeParse(parsed.activeEnv);
    if (kept === 0 || kept < Object.keys(rawEnvironments).length || !activeEnv.success) warnCorruptConfig();
    cached = {
      ...parsed,
      activeEnv: activeEnv.success ? activeEnv.data : DEFAULT_CONFIG.activeEnv,
      // Cloned: setEnvApiKey mutates the cached config in place.
      environments: kept > 0 ? environments : structuredClone(DEFAULT_CONFIG.environments),
    };
  } catch {
    warnCorruptConfig();
    cached = DEFAULT_CONFIG;
  }
  return cached;
}

/** Per profile, so one malformed entry can't cost the valid ones when the next save persists the repair. */
function validProfiles(raw: Record<string, unknown>): Record<string, EnvironmentProfile> {
  const valid: Record<string, EnvironmentProfile> = {};
  for (const [name, profile] of Object.entries(raw)) {
    const result = EnvironmentProfileSchema.safeParse(profile);
    if (result.success) valid[name] = result.data;
  }
  return valid;
}

function warnCorruptConfig(): void {
  console.error(`  Warning: config file corrupted, using defaults. Run: ${cliName()} env use <env>`);
}

export function saveConfig(config: HydraOsConfig): void {
  ensureConfigDir();
  writeFileSync(getConfigFile(), JSON.stringify(config, null, 2) + '\n', { mode: 0o600, encoding: 'utf-8' });
  cached = config;
}

/** Checks the file, not the cache: program startup reads the config (getConnectionMode) before any action runs, which caches the in-memory defaults. */
export function initConfigIfNeeded(): HydraOsConfig {
  if (!existsSync(getConfigFile())) {
    saveConfig(DEFAULT_CONFIG);
  }
  return getConfig();
}

export function getActiveEnv(): string {
  return validateEnvName(getConfig().activeEnv);
}

// The browser bundle bakes process.env.HYDRAOS_BRIDGE, so it is read by name before the fallback.
function isBridgeMode(): boolean {
  return (process.env.HYDRAOS_BRIDGE || envFallback('HYDRAOS_BRIDGE', 'BROKKR_BRIDGE', process.env)) === '1';
}

export function getConnectionMode(): 'http' | 'bridge' {
  if (isBridgeMode()) return 'bridge';

  const config = getConfig();
  const env = config.environments[config.activeEnv];
  return env?.connectionMode ?? 'http';
}

export function getApiUrl(): string {
  const config = getConfig();
  const env = config.environments[config.activeEnv];
  if (!env) {
    throw new Error(`Unknown environment: ${config.activeEnv}`);
  }
  return env.apiUrl;
}

export function setActiveEnv(name: string): void {
  validateEnvName(name);
  const config = getConfig();
  if (!config.environments[name]) {
    const available = Object.keys(config.environments).join(', ');
    throw new Error(`Unknown environment "${name}". Available: ${available}`);
  }
  saveConfig({ ...config, activeEnv: name });
}

export function listEnvironments(): Array<{
  name: string;
  apiUrl: string;
  connectionMode: 'http' | 'bridge';
  active: boolean;
}> {
  const config = getConfig();
  return Object.entries(config.environments).map(([name, env]) => ({
    name,
    apiUrl: env.apiUrl,
    connectionMode: env.connectionMode ?? 'http',
    active: name === config.activeEnv,
  }));
}

export function getEnvApiKey(): string | undefined {
  const config = getConfig();
  return config.environments[config.activeEnv]?.apiKey;
}

/** Reads `HYDRAOS_API_KEY`. All reads must go through this trim: `login` trims before saving, so a padded value would log in fine then fail auth in commands that prefer the raw env var. */
export function getProcessApiKey(): string | undefined {
  return process.env.HYDRAOS_API_KEY?.trim() || undefined;
}

export function setEnvApiKey(apiKey: string): void {
  const config = getConfig();
  const env = config.environments[config.activeEnv];
  if (!env) return;
  env.apiKey = apiKey;
  saveConfig(config);
}

export function clearEnvApiKey(): void {
  const config = getConfig();
  const env = config.environments[config.activeEnv];
  if (!env?.apiKey) return;
  delete env.apiKey;
  saveConfig(config);
}

/** Needed by the long-running MCP server to pick up external `hydraos env use` / `hydraos login` changes. */
export function invalidateConfigCache(): void {
  cached = null;
}
