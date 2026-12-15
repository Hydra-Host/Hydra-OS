import {
  DEFAULT_TIER_THRESHOLDS,
  DEVICE_MONITORING_STATE_TTL_SECONDS,
  TELEGRAF_DEFAULT_ACTIVE_DEVICE_RESCAN_SECONDS,
  TELEGRAF_DEFAULT_HALF_OPEN_COOLDOWN_SECONDS,
  TELEGRAF_DEFAULT_SNMP_PROBE_SECONDS,
  TELEGRAF_DEFAULT_STATE_REFRESH_SECONDS,
  TELEGRAF_DEFAULT_TARGET_REFRESH_SECONDS,
  TELEGRAF_DEFAULT_UNRESOLVED_RETRY_SECONDS,
  type TierThresholds,
} from '@repo/monitoring-common';

const STRICT_INT_PATTERN = /^\s*[+-]?\d+(?:_\d+)*\s*$/;

function parseStrictInt(name: string, value: string): number {
  if (!STRICT_INT_PATTERN.test(value)) {
    throw new Error(`${name} must be an integer, got ${JSON.stringify(value)}`);
  }
  return Number.parseInt(value.replace(/_/g, ''), 10);
}

function parseStrictFloat(name: string, value: string): number {
  const coerced = Number(value);
  if (Number.isNaN(coerced) && value.trim().toLowerCase() !== 'nan') {
    throw new Error(`${name} must be a number, got ${JSON.stringify(value)}`);
  }
  return coerced;
}

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = env[name];
  if (v === undefined) return fallback;
  return parseStrictInt(name, v);
}

// zero would rescan the whole keyspace or probe every device on each 10s tick, and suspend on one failure
function envPositiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = envInt(env, name, fallback);
  if (value < 1) throw new Error(`${name} must be a positive integer, got ${value}`);
  return value;
}

function envFloat(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const v = env[name];
  if (v === undefined) return fallback;
  return parseStrictFloat(name, v);
}

function envBool(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const v = env[name];
  if (v === undefined) return fallback;
  return v.toLowerCase() === 'true';
}

export interface MonitoringConfig {
  monitoringLogsEnabled: boolean;
  telegrafEnabled: boolean;
}

export function buildMonitoringConfig(env: NodeJS.ProcessEnv = process.env): MonitoringConfig {
  return {
    monitoringLogsEnabled: envBool(env, 'MONITORING_LOGS_ENABLED', false),
    telegrafEnabled: envBool(env, 'TELEGRAF_ENABLED', false),
  };
}

export interface SnmpMonitoringConfig {
  commandTimeoutSeconds: number;
  maxWalkResults: number;
  bulkWalkMaxRepetitions: number;
  engineRecycleHours: number;
  requestTimeoutSeconds: number;
  allowedVersions: ReadonlyArray<string>;
  allowedAuthProtocols: ReadonlyArray<string>;
  allowedPrivProtocols: ReadonlyArray<string>;
  allowedSecurityLevels: ReadonlyArray<string>;
}

const SNMP_ALLOWED_VERSIONS: ReadonlyArray<string> = Object.freeze(['1', '2c', '3']);

const SNMP_ALLOWED_AUTH_PROTOCOLS: ReadonlyArray<string> = Object.freeze([
  'MD5',
  'SHA',
  'SHA224',
  'SHA256',
  'SHA384',
  'SHA512',
]);

const SNMP_ALLOWED_PRIV_PROTOCOLS: ReadonlyArray<string> = Object.freeze(['DES', 'AES128', 'AES256']);

const SNMP_ALLOWED_SECURITY_LEVELS: ReadonlyArray<string> = Object.freeze(['noAuthNoPriv', 'authNoPriv', 'authPriv']);

export interface DiscoveryTiming {
  activeDeviceRescanMs: number;
  unresolvedRetryMs: number;
  // null when the zone switched snmp collection off, which stops the probe too
  snmpProbeMs: number | null;
  stateRefreshMs: number;
  stateTtlMs: number;
  halfOpenCooldownMs: number;
  targetRefreshMs: number;
}

export interface TelegrafManagerPublisherConfig {
  // Null disables the push (zone-controller-writer mode); otherwise the co-located manager's base URL.
  managerUrl: string | null;
  pushIntervalSeconds: number;
  snapshotEveryTicks: number;
  timeoutMs: number;
  // this zone controller's fallbacks when the zone leaves a timing or threshold unset
  timing: DiscoveryTiming;
  tierThresholds: TierThresholds;
}

export function buildTelegrafManagerPublisherConfig(
  env: NodeJS.ProcessEnv = process.env,
): TelegrafManagerPublisherConfig {
  const raw = env.TELEGRAF_MANAGER_URL?.trim();
  const stateRefreshSeconds = envPositiveInt(
    env,
    'TELEGRAF_STATE_REFRESH_SECONDS',
    TELEGRAF_DEFAULT_STATE_REFRESH_SECONDS,
  );
  const stateTtlSeconds = envPositiveInt(env, 'TELEGRAF_STATE_TTL_SECONDS', DEVICE_MONITORING_STATE_TTL_SECONDS);
  if (stateRefreshSeconds >= stateTtlSeconds) {
    throw new Error(
      `TELEGRAF_STATE_REFRESH_SECONDS (${stateRefreshSeconds}) must be below TELEGRAF_STATE_TTL_SECONDS (${stateTtlSeconds})`,
    );
  }
  return {
    managerUrl: raw ? raw.replace(/\/+$/, '') : null,
    pushIntervalSeconds: envFloat(env, 'TELEGRAF_MANAGER_PUSH_INTERVAL', 10),
    snapshotEveryTicks: envInt(env, 'TELEGRAF_MANAGER_SNAPSHOT_EVERY', 6),
    timing: {
      activeDeviceRescanMs:
        envPositiveInt(env, 'TELEGRAF_ACTIVE_DEVICE_RESCAN_SECONDS', TELEGRAF_DEFAULT_ACTIVE_DEVICE_RESCAN_SECONDS) *
        1000,
      unresolvedRetryMs:
        envPositiveInt(env, 'TELEGRAF_UNRESOLVED_RETRY_SECONDS', TELEGRAF_DEFAULT_UNRESOLVED_RETRY_SECONDS) * 1000,
      snmpProbeMs: envPositiveInt(env, 'TELEGRAF_SNMP_PROBE_SECONDS', TELEGRAF_DEFAULT_SNMP_PROBE_SECONDS) * 1000,
      stateRefreshMs: stateRefreshSeconds * 1000,
      stateTtlMs: stateTtlSeconds * 1000,
      halfOpenCooldownMs:
        envPositiveInt(env, 'TELEGRAF_HALF_OPEN_COOLDOWN_SECONDS', TELEGRAF_DEFAULT_HALF_OPEN_COOLDOWN_SECONDS) * 1000,
      targetRefreshMs:
        envPositiveInt(env, 'TELEGRAF_TARGET_REFRESH_SECONDS', TELEGRAF_DEFAULT_TARGET_REFRESH_SECONDS) * 1000,
    },
    tierThresholds: {
      degradeAfter: envPositiveInt(env, 'TELEGRAF_TIER_DEGRADE_AFTER', DEFAULT_TIER_THRESHOLDS.degradeAfter),
      unauthorizedAfter: envPositiveInt(
        env,
        'TELEGRAF_TIER_UNAUTHORIZED_AFTER',
        DEFAULT_TIER_THRESHOLDS.unauthorizedAfter,
      ),
      suspendAfter: envPositiveInt(env, 'TELEGRAF_TIER_SUSPEND_AFTER', DEFAULT_TIER_THRESHOLDS.suspendAfter),
      recoverSuccesses: envPositiveInt(
        env,
        'TELEGRAF_TIER_RECOVER_SUCCESSES',
        DEFAULT_TIER_THRESHOLDS.recoverSuccesses,
      ),
    },
    timeoutMs: envInt(env, 'TELEGRAF_MANAGER_PUSH_TIMEOUT_MS', 5000),
  };
}

export function buildSnmpMonitoringConfig(env: NodeJS.ProcessEnv = process.env): SnmpMonitoringConfig {
  return {
    commandTimeoutSeconds: envInt(env, 'SNMP_COMMAND_TIMEOUT', 10),
    maxWalkResults: envInt(env, 'SNMP_MAX_WALK_RESULTS', 1000),
    bulkWalkMaxRepetitions: envInt(env, 'SNMP_BULK_WALK_MAX_REPS', 25),
    engineRecycleHours: envFloat(env, 'SNMP_ENGINE_RECYCLE_HOURS', 4),
    requestTimeoutSeconds: envInt(env, 'SNMP_REQUEST_TIMEOUT', 120),
    allowedVersions: SNMP_ALLOWED_VERSIONS,
    allowedAuthProtocols: SNMP_ALLOWED_AUTH_PROTOCOLS,
    allowedPrivProtocols: SNMP_ALLOWED_PRIV_PROTOCOLS,
    allowedSecurityLevels: SNMP_ALLOWED_SECURITY_LEVELS,
  };
}

let _monitoringConfig: MonitoringConfig | null = null;
let _snmpMonitoringConfig: SnmpMonitoringConfig | null = null;

export function getMonitoringConfig(): MonitoringConfig {
  if (_monitoringConfig === null) {
    _monitoringConfig = buildMonitoringConfig();
  }
  return _monitoringConfig;
}

export function getSnmpMonitoringConfig(): SnmpMonitoringConfig {
  if (_snmpMonitoringConfig === null) {
    _snmpMonitoringConfig = buildSnmpMonitoringConfig();
  }
  return _snmpMonitoringConfig;
}
