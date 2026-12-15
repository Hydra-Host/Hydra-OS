import { join } from 'node:path';

import type { LogLevel } from '@nestjs/common';
import {
  DEFAULT_TIER_THRESHOLDS,
  redfishTlsVerifyFrom,
  simRedfishConfigFrom,
  simRedfishEnvShape,
  TELEGRAF_AGENT_SETTING_BOUNDS,
  TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS,
  TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS,
  TELEGRAF_DEFAULT_HALF_OPEN_COOLDOWN_SECONDS,
  TELEGRAF_DEFAULT_IPMI_HOST_CONCURRENCY,
  TELEGRAF_DEFAULT_METRIC_BATCH_SIZE,
  TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT,
  TELEGRAF_DEFAULT_PING_COUNT,
  TELEGRAF_DEFAULT_PROBE_TIMEOUT_SECONDS,
  TELEGRAF_DEFAULT_REDFISH_HOST_CONCURRENCY,
  type HostConcurrencyLimits,
  type SimRedfishConfig,
  type TierThresholds,
} from '@repo/monitoring-common';
import { LOG_LEVEL_NAMES, resolveNestLogLevels } from '@repo/utils';
import { z } from 'zod';

// Where the nunjucks template lives. Dev cwd is the app dir; the Docker image sets the env.
export function resolveAssetsDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.TELEGRAF_MANAGER_ASSETS_DIR ?? join(process.cwd(), 'assets');
}

const DEFAULT_PORT = 8090;
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_BRIDGE_API_URL = 'http://127.0.0.1:8080';
const DEFAULT_OUTPUT_CONF_PATH = '/local/telegraf.d/owned.conf';
const DEFAULT_BASE_CONF_PATH = '/local/telegraf.d/base.conf';
// the official telegraf image drops to this group before loading the config
const DEFAULT_CONF_GID = 999;
const DEFAULT_POLL_INTERVAL_SECONDS = 10;

export const TELEGRAF_MANAGER_VERSION = process.env.TELEGRAF_MANAGER_VERSION ?? '0.1.0';

export interface BaseConfSettings {
  readonly path: string;
  readonly zoneId: string;
  readonly hostname: string;
  readonly bridgeNodeName: string;
  readonly thanosConfigured: boolean;
  readonly clickhouseConfigured: boolean;
  readonly agentDefaults: AgentDefaults;
}

export interface AgentDefaults {
  readonly agentIntervalSeconds: number;
  readonly flushIntervalSeconds: number;
  readonly metricBatchSize: number;
  readonly metricBufferLimit: number;
}

export interface TelegrafManagerConfig {
  readonly port: number;
  readonly host: string;
  // Loopback zone controller this manager reads inventory from and proxies device access through.
  readonly zctrlApiUrl: string;
  // shared secret the zone controller's credential routes require; unset means it refuses them
  readonly credentialsToken: string | undefined;
  // verify bmc certificates on direct redfish calls; mirrors the zone controller's REDFISH_TLS_VERIFY
  readonly redfishTlsVerify: boolean;
  // the zone controller's simulated-BMC reading, so the two reach a BMC on the same coordinates
  readonly simRedfish: SimRedfishConfig;
  readonly outputConfPath: string;
  readonly base: BaseConfSettings | null;
  // group given read access to the rendered config when the manager runs as root
  readonly confGid: number;
  readonly pollIntervalSeconds: number;
  // fallback when the zone leaves it unset; matches the zone controller's env var name
  readonly halfOpenCooldownSeconds: number;
  // fallbacks when the zone leaves them unset; tier and concurrency env names match the zone controller's
  readonly pingCount: number;
  readonly tierThresholds: TierThresholds;
  readonly hostConcurrency: HostConcurrencyLimits;
  readonly probeTimeoutSeconds: number;
  // nest levels to print, from LOG_LEVEL
  readonly logLevels: LogLevel[];
}

const flag = z
  .enum(['true', 'false'])
  .default('false')
  .transform((value) => value === 'true');
const optionalFlag = z
  .enum(['true', 'false'])
  .optional()
  .transform((value) => (value === undefined ? undefined : value === 'true'));
const optionalText = z.string().trim().optional();

const agentDefault = (fallback: number, { min, max }: { readonly min: number; readonly max: number }) =>
  z.preprocess(
    (value) => (value === '' ? undefined : value),
    z.coerce.number().int().min(min).max(max).default(fallback),
  );

const count = (fallback: number) => z.coerce.number().int().min(1).max(20).default(fallback);

const envSchema = z.object({
  // an unknown level fails the boot rather than silently printing everything
  LOG_LEVEL: z
    .string()
    .default('info')
    .transform((level, ctx): LogLevel[] => {
      const levels = resolveNestLogLevels(level);
      if (levels) return levels;
      ctx.addIssue({ code: 'custom', message: `LOG_LEVEL must be one of ${LOG_LEVEL_NAMES.join(', ')}` });
      return z.NEVER;
    }),
  PORT: z.coerce.number().int().positive().default(DEFAULT_PORT),
  HOST: z.string().min(1).default(DEFAULT_HOST),
  BRIDGE_API_URL: z.string().url().default(DEFAULT_BRIDGE_API_URL),
  BRIDGE_CREDENTIALS_TOKEN: z.string().min(1).optional(),
  REDFISH_TLS_VERIFY: z.string().optional(),
  ...simRedfishEnvShape,
  TELEGRAF_OWNED_CONF_PATH: z.string().min(1).default(DEFAULT_OUTPUT_CONF_PATH),
  TELEGRAF_MANAGER_OWNS_BASE: flag,
  TELEGRAF_BASE_CONF_PATH: z.string().min(1).default(DEFAULT_BASE_CONF_PATH),
  ZONE_ID: optionalText,
  TELEGRAF_HOSTNAME: optionalText,
  BRIDGE_NODE_NAME: optionalText,
  THANOS_CONFIGURED: optionalFlag,
  CLICKHOUSE_CONFIGURED: optionalFlag,
  TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS: agentDefault(
    TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS,
    TELEGRAF_AGENT_SETTING_BOUNDS.agentIntervalSeconds,
  ),
  TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS: agentDefault(
    TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS,
    TELEGRAF_AGENT_SETTING_BOUNDS.flushIntervalSeconds,
  ),
  TELEGRAF_DEFAULT_METRIC_BATCH_SIZE: agentDefault(
    TELEGRAF_DEFAULT_METRIC_BATCH_SIZE,
    TELEGRAF_AGENT_SETTING_BOUNDS.metricBatchSize,
  ),
  TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT: agentDefault(
    TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT,
    TELEGRAF_AGENT_SETTING_BOUNDS.metricBufferLimit,
  ),
  TELEGRAF_CONF_GID: z.coerce.number().int().nonnegative().default(DEFAULT_CONF_GID),
  TELEGRAF_MANAGER_POLL_INTERVAL_SECONDS: z.coerce.number().positive().default(DEFAULT_POLL_INTERVAL_SECONDS),
  TELEGRAF_HALF_OPEN_COOLDOWN_SECONDS: z.coerce
    .number()
    .int()
    .min(30)
    .max(3600)
    .default(TELEGRAF_DEFAULT_HALF_OPEN_COOLDOWN_SECONDS),
  TELEGRAF_PING_COUNT: count(TELEGRAF_DEFAULT_PING_COUNT),
  TELEGRAF_TIER_DEGRADE_AFTER: count(DEFAULT_TIER_THRESHOLDS.degradeAfter),
  TELEGRAF_TIER_UNAUTHORIZED_AFTER: count(DEFAULT_TIER_THRESHOLDS.unauthorizedAfter),
  TELEGRAF_TIER_SUSPEND_AFTER: count(DEFAULT_TIER_THRESHOLDS.suspendAfter),
  TELEGRAF_TIER_RECOVER_SUCCESSES: count(DEFAULT_TIER_THRESHOLDS.recoverSuccesses),
  MONITORING_HOST_REDFISH_CONCURRENCY: z.coerce
    .number()
    .int()
    .min(1)
    .max(16)
    .default(TELEGRAF_DEFAULT_REDFISH_HOST_CONCURRENCY),
  MONITORING_HOST_IPMI_CONCURRENCY: z.coerce
    .number()
    .int()
    .min(1)
    .max(8)
    .default(TELEGRAF_DEFAULT_IPMI_HOST_CONCURRENCY),
  TELEGRAF_PROBE_TIMEOUT_SECONDS: z.coerce
    .number()
    .int()
    .min(1)
    .max(120)
    .default(TELEGRAF_DEFAULT_PROBE_TIMEOUT_SECONDS),
});

type ParsedEnv = z.infer<typeof envSchema>;

const BASE_REQUIRED = [
  'ZONE_ID',
  'TELEGRAF_HOSTNAME',
  'BRIDGE_NODE_NAME',
  'THANOS_CONFIGURED',
  'CLICKHOUSE_CONFIGURED',
] as const;

function baseConfSettings(parsed: ParsedEnv): BaseConfSettings | null {
  if (!parsed.TELEGRAF_MANAGER_OWNS_BASE) return null;
  const missing = BASE_REQUIRED.filter((name) => parsed[name] === undefined || parsed[name] === '');
  if (missing.length > 0) {
    throw new Error(`TELEGRAF_MANAGER_OWNS_BASE=true needs ${missing.join(', ')}`);
  }
  if (parsed.TELEGRAF_DEFAULT_METRIC_BATCH_SIZE > parsed.TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT) {
    throw new Error(
      `TELEGRAF_DEFAULT_METRIC_BATCH_SIZE (${parsed.TELEGRAF_DEFAULT_METRIC_BATCH_SIZE}) must not be above TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT (${parsed.TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT})`,
    );
  }
  return {
    path: parsed.TELEGRAF_BASE_CONF_PATH,
    zoneId: parsed.ZONE_ID ?? '',
    hostname: parsed.TELEGRAF_HOSTNAME ?? '',
    bridgeNodeName: parsed.BRIDGE_NODE_NAME ?? '',
    thanosConfigured: parsed.THANOS_CONFIGURED === true,
    clickhouseConfigured: parsed.CLICKHOUSE_CONFIGURED === true,
    agentDefaults: {
      agentIntervalSeconds: parsed.TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS,
      flushIntervalSeconds: parsed.TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS,
      metricBatchSize: parsed.TELEGRAF_DEFAULT_METRIC_BATCH_SIZE,
      metricBufferLimit: parsed.TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT,
    },
  };
}

export function loadTelegrafManagerConfig(env: NodeJS.ProcessEnv = process.env): TelegrafManagerConfig {
  const parsed = envSchema.parse(env);
  return {
    port: parsed.PORT,
    host: parsed.HOST,
    zctrlApiUrl: parsed.BRIDGE_API_URL.replace(/\/+$/, ''),
    credentialsToken: parsed.BRIDGE_CREDENTIALS_TOKEN,
    redfishTlsVerify: redfishTlsVerifyFrom(parsed.REDFISH_TLS_VERIFY),
    simRedfish: simRedfishConfigFrom(parsed),
    outputConfPath: parsed.TELEGRAF_OWNED_CONF_PATH,
    base: baseConfSettings(parsed),
    confGid: parsed.TELEGRAF_CONF_GID,
    pollIntervalSeconds: parsed.TELEGRAF_MANAGER_POLL_INTERVAL_SECONDS,
    halfOpenCooldownSeconds: parsed.TELEGRAF_HALF_OPEN_COOLDOWN_SECONDS,
    pingCount: parsed.TELEGRAF_PING_COUNT,
    tierThresholds: {
      degradeAfter: parsed.TELEGRAF_TIER_DEGRADE_AFTER,
      unauthorizedAfter: parsed.TELEGRAF_TIER_UNAUTHORIZED_AFTER,
      suspendAfter: parsed.TELEGRAF_TIER_SUSPEND_AFTER,
      recoverSuccesses: parsed.TELEGRAF_TIER_RECOVER_SUCCESSES,
    },
    hostConcurrency: {
      redfish: parsed.MONITORING_HOST_REDFISH_CONCURRENCY,
      ipmi: parsed.MONITORING_HOST_IPMI_CONCURRENCY,
    },
    probeTimeoutSeconds: parsed.TELEGRAF_PROBE_TIMEOUT_SECONDS,
    logLevels: parsed.LOG_LEVEL,
  };
}
