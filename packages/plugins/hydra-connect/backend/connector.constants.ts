export const REQUEST_TIMEOUT_MS = 15_000;

// Keys are relative: the host's plugin Redis client prefixes them with plugin:hydra-connect:.
export const REGISTER_LOCK_KEY = 'register:lock';
// Long enough to outlive a slow register.
export const REGISTER_LOCK_TTL_SECONDS = 600;
export const REGISTER_BACKOFF_BASE_MS = 5_000;
export const REGISTER_BACKOFF_MAX_MS = 10 * 60_000;

// Never released, so one replica heartbeats per minute; below the interval so the next tick can take it.
export const HEARTBEAT_LOCK_KEY = 'cron-lock:heartbeat';
export const HEARTBEAT_LOCK_TTL_SECONDS = 50;

// One replica long-polls the command channel, holding a lock it renews while it polls.
export const COMMANDS_LEADER_KEY = 'commands:leader';
export const COMMANDS_LEADER_TTL_SECONDS = 45;
export const COMMANDS_LEADER_RENEW_MS = 15_000;
// How often a replica without the lock (or without a registration) checks again.
export const COMMANDS_IDLE_MS = 15_000;
export const COMMANDS_WAIT_SECONDS = 30;
export const COMMANDS_POLL_TIMEOUT_MS = 35_000;
export const COMMANDS_BACKOFF_BASE_MS = 1_000;
export const COMMANDS_BACKOFF_MAX_MS = 5 * 60_000;

const FALLBACK_HYDRAOS_VERSION = '0.0.0-dev';

// The hub image sets HYDRAOS_VERSION from its VERSION build arg, the same source as core API_VERSION.
// Parsed as apps/api/src/common/local-simulation.ts does.
export function isSimulation(): boolean {
  return process.env.LOCAL_SIMULATION_ENABLED === 'true';
}

export function hydraosVersion(): string {
  return process.env.HYDRAOS_VERSION?.trim() || FALLBACK_HYDRAOS_VERSION;
}
