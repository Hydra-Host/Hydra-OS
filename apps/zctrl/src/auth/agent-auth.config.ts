import type { SessionIntegrityMode } from '@repo/agent-channel-server';

const MIN_TOKEN_BYTES = 16;

export interface AgentAuthConfig {
  tokenBytes: number;
  discoveryTtlS: number;
  deviceTtlS: number;
  bootstrapTtlS: number;
  bootstrapEnabled: boolean;
  deviceMaxLifetimeS: number;
  sessionIntegrityMode: SessionIntegrityMode;
  sessionRecheckS: number;
  allowUnboundSessions: boolean;
}

const STRICT_INT_PATTERN = /^\s*[+-]?\d+(?:_\d+)*\s*$/;

function parseIntOrDefault(value: string | undefined, def: number): number {
  if (value === undefined) return def;
  if (!STRICT_INT_PATTERN.test(value)) return def;
  return Number.parseInt(value.replace(/_/g, ''), 10);
}

// Redis SETEX rejects non-positive TTLs, so a zero/negative bootstrap TTL would mint never-expiring keys.
function parsePositiveIntOrDefault(value: string | undefined, def: number): number {
  const parsed = parseIntOrDefault(value, def);
  return parsed <= 0 ? def : parsed;
}

export function buildAgentAuthConfig(env: NodeJS.ProcessEnv = process.env): AgentAuthConfig {
  return {
    tokenBytes: Math.max(MIN_TOKEN_BYTES, parseIntOrDefault(env.AGENT_AUTH_TOKEN_BYTES, 32)),
    discoveryTtlS: parseIntOrDefault(env.AGENT_AUTH_DISCOVERY_TTL_S, 86_400),
    deviceTtlS: parseIntOrDefault(env.AGENT_AUTH_DEVICE_TTL_S, 86_400),
    bootstrapTtlS: parsePositiveIntOrDefault(env.AGENT_AUTH_BOOTSTRAP_TTL_S, 900),
    // Only an explicit `false` (the rollback switch) re-embeds the agent token in discovery images.
    bootstrapEnabled: (env.AGENT_AUTH_BOOTSTRAP_ENABLED ?? '').trim().toLowerCase() !== 'false',
    deviceMaxLifetimeS: parsePositiveIntOrDefault(env.AGENT_AUTH_DEVICE_MAX_LIFETIME_S, 604_800),
    // only an explicit `observe` turns the session checks into log-only.
    sessionIntegrityMode:
      (env.AGENT_AUTH_SESSION_INTEGRITY_MODE ?? '').trim().toLowerCase() === 'observe' ? 'observe' : 'enforce',
    sessionRecheckS: parsePositiveIntOrDefault(env.AGENT_AUTH_SESSION_RECHECK_S, 30),
    allowUnboundSessions: (env.AGENT_AUTH_ALLOW_UNBOUND_SESSIONS ?? '').trim().toLowerCase() !== 'false',
  };
}

let cached: AgentAuthConfig | null = null;

export function getAgentAuthConfig(): AgentAuthConfig {
  if (cached === null) {
    cached = buildAgentAuthConfig();
  }
  return cached;
}

export function resetAgentAuthConfigForTests(): void {
  cached = null;
}
