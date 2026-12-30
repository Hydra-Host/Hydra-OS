import { envFallback } from './env-fallback';

export const SANDBOX_REFUSED_KEYS = [
  'CLICKHOUSE_PASSWORD',
  'AIVEN_THANOS_PASSWORD',
  'SMTP_HOST',
  'SMTP_PASS',
  'S3_ACCESS_KEY_ID',
  'S3_SECRET_ACCESS_KEY',
  'PYLON_API_TOKEN',
  'MAILGUN_API_KEY',
  'HUBSPOT_ACCESS_TOKEN',
  'SALESFORCE_CLIENT_SECRET',
  'NETBIRD_API_TOKEN',
  'REDISCLOUD_API_KEY',
  'REDISCLOUD_API_SECRET',
  'COMMERCE_API_KEY',
  'GRAVWELL_API_TOKEN',
  'CONNECT_ADMIN_KEY',
  'GOOGLE_MAPS_API_KEY',
  'RADAR_SECRET_KEY',
  'NOMAD_TOKEN',
  'NETRIS_PASSWORD',
  'BRIDGE_GITLAB_READ_DEPLOY_TOKEN',
  'ZCTRL_TELEGRAF_REMOTE_WRITE_PASSWORD',
  'ZCTRL_HF_TOKEN',
  // Signs the admin relay on the shared Redis. A sandbox has its own Redis and no relay; the live key must never reach one.
  'ADMIN_RELAY_HMAC_KEY',
] as const;

/** Datastores a sandbox must have; the Nomad spec points them at the instance's own copies. */
export const SANDBOX_REQUIRED_KEYS = ['DATABASE_URL', 'REDIS_URL'] as const;

export type SandboxEnv = Readonly<Record<string, string | undefined>>;

/**
 * True when the process runs as a sandbox instance: no billing, no live third-party call. Either name set to
 * 'true' is a sandbox, so a new name set to anything else never turns off a sandbox the old name turns on.
 */
export function isSandbox(env: SandboxEnv): boolean {
  if (env.HYDRAOS_SANDBOX === 'true') return true;
  return envFallback('HYDRAOS_SANDBOX', 'BROKKR_SANDBOX', { BROKKR_SANDBOX: env.BROKKR_SANDBOX }) === 'true';
}

/** The rules a sandbox env breaks, one line per key. Names keys only, never a value. */
export function sandboxEnvIssues(env: SandboxEnv): string[] {
  if (!isSandbox(env)) return [];
  const issues: string[] = [];
  for (const key of SANDBOX_REFUSED_KEYS) {
    if (env[key]) issues.push(`${key}: live credential is set`);
  }
  for (const key of SANDBOX_REQUIRED_KEYS) {
    if (!env[key]) issues.push(`${key}: required in sandbox mode`);
  }
  return issues;
}

/** Boot gate for both bootstraps. A sandbox with one live key set does not start. */
export function assertSandboxEnvSafe(env: SandboxEnv): void {
  const issues = sandboxEnvIssues(env);
  if (issues.length === 0) return;
  throw new Error(`HYDRAOS_SANDBOX=true refuses this environment:\n${issues.map((line) => `  ${line}`).join('\n')}`);
}

/** The host of a URL for a log line, never its credentials. */
export function hostOf(url: string | undefined): string {
  if (!url) return 'unset';
  try {
    return new URL(url).host;
  } catch {
    return 'unparsable';
  }
}

/** Banner lines for the boot log. */
export function describeSandbox(env: SandboxEnv): string[] {
  if (!isSandbox(env)) return [];
  return [
    'SANDBOX MODE ACTIVE: no billing, no email, no outbound integration call.',
    `  env ${env.HH_ENV ?? 'unset'}, database host ${hostOf(env.DATABASE_URL)}, redis host ${hostOf(env.REDIS_URL)}`,
  ];
}
