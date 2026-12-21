type HubHostEnv = Readonly<Record<string, string | undefined>>;

const SINGLE_URL_KEYS = ['BASE_URL', 'WEB_BASE_URL', 'STAFF_BASE_URL', 'PHONE_HOME_BASE_URL'] as const;

export const HUB_HOST_WEBHOOK_MESSAGE = 'Endpoint must not be a host name of this hub';

function normalizedHostname(value: string): string | null {
  try {
    const { hostname } = new URL(value);
    if (!hostname) return null;
    return hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  } catch {
    return null;
  }
}

export function hubHostnames(env: HubHostEnv): ReadonlySet<string> {
  const values = SINGLE_URL_KEYS.map((key) => env[key]);
  values.push(...(env.BETTER_AUTH_TRUSTED_ORIGINS ?? '').split(','));

  const names = new Set<string>();
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || trimmed.includes('*')) continue;
    const hostname = normalizedHostname(trimmed);
    if (hostname) names.add(hostname);
  }
  return names;
}

export function isHubHostname(endpoint: string, env: HubHostEnv): boolean {
  const hostname = normalizedHostname(endpoint);
  return hostname !== null && hubHostnames(env).has(hostname);
}
