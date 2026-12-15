import { z } from 'zod';

export const TELEGRAF_INTERVAL_GROUPS = [
  'icmp',
  'chassis_status',
  'sensors',
  'health',
  'inventory',
  'pdu_snmp',
  'cdu',
] as const;
export type TelegrafIntervalGroup = (typeof TELEGRAF_INTERVAL_GROUPS)[number];

// Four cadence tiers: liveness fast, telemetry mid, health slow, identity hourly
export const TELEGRAF_DEFAULT_INTERVAL_SECONDS: Readonly<Record<TelegrafIntervalGroup, number>> = {
  icmp: 60,
  chassis_status: 120,
  sensors: 300,
  health: 600,
  inventory: 3600,
  pdu_snmp: 300,
  cdu: 60,
};
export const TELEGRAF_DEFAULT_SCRAPE_TIMEOUT_SECONDS = 90;
export const TELEGRAF_DEFAULT_SNMP_TIMEOUT_SECONDS = 10;
export const TELEGRAF_DEFAULT_PING_COUNT = 3;
// zone-controller-side cadences; the rescan walks the whole shared keyspace, so it runs rarely
export const TELEGRAF_DEFAULT_ACTIVE_DEVICE_RESCAN_SECONDS = 1800;
export const TELEGRAF_DEFAULT_UNRESOLVED_RETRY_SECONDS = 60;
export const TELEGRAF_DEFAULT_SNMP_PROBE_SECONDS = 60;
export const TELEGRAF_DEFAULT_STATE_REFRESH_SECONDS = 300;
export const TELEGRAF_DEFAULT_HALF_OPEN_COOLDOWN_SECONDS = 300;
// a backstop: the hub announces device and credential changes, and the zone controller reads those devices again at once
export const TELEGRAF_DEFAULT_TARGET_REFRESH_SECONDS = 3600;
export const TELEGRAF_DEFAULT_PROBE_TIMEOUT_SECONDS = 8;
export const TELEGRAF_DEFAULT_REDFISH_HOST_CONCURRENCY = 3;
export const TELEGRAF_DEFAULT_IPMI_HOST_CONCURRENCY = 1;

export const TELEGRAF_REMOTE_WRITE_MODES = ['thanos', 'thanos+clickhouse', 'clickhouse'] as const;
export type TelegrafRemoteWrite = (typeof TELEGRAF_REMOTE_WRITE_MODES)[number];
export const TELEGRAF_DEFAULT_REMOTE_WRITE: TelegrafRemoteWrite = 'thanos';
export const TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS = 30;
export const TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS = 30;
export const TELEGRAF_DEFAULT_METRIC_BATCH_SIZE = 1000;
export const TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT = 100000;
export const TELEGRAF_AGENT_SETTING_BOUNDS = {
  agentIntervalSeconds: { min: 1, max: 3600 },
  flushIntervalSeconds: { min: 1, max: 3600 },
  metricBatchSize: { min: 1, max: 100_000 },
  metricBufferLimit: { min: 100, max: 10_000_000 },
} as const;

export const telegrafExtValueSchema = z.union([z.string(), z.number(), z.boolean()]);
export type TelegrafExtValue = z.infer<typeof telegrafExtValueSchema>;

// protocols a zone can switch off; snmp covers pdus and switches, redfish covers bmcs and cdus
export const TELEGRAF_COLLECTION_SOURCES = ['icmp', 'ipmi', 'redfish', 'snmp'] as const;
export type TelegrafCollectionSource = (typeof TELEGRAF_COLLECTION_SOURCES)[number];

const optionalPositiveInt = z.number().int().positive().nullable();

const intervalsSecondsShape: Record<TelegrafIntervalGroup, typeof optionalPositiveInt> = {
  icmp: optionalPositiveInt,
  chassis_status: optionalPositiveInt,
  sensors: optionalPositiveInt,
  health: optionalPositiveInt,
  inventory: optionalPositiveInt,
  pdu_snmp: optionalPositiveInt,
  cdu: optionalPositiveInt,
};

// published by the hub at `{zoneUuid}:config:telegraf` and forwarded by the zone controller untouched; null = default.
// bounds are enforced at the hub; this only guards the manager against a malformed atom.
export const zoneTelegrafConfigSchema = z.object({
  intervalsSeconds: z.object(intervalsSecondsShape),
  scrapeTimeoutSeconds: optionalPositiveInt,
  snmpTimeoutSeconds: optionalPositiveInt,
  pingCount: optionalPositiveInt,
  // optional so an atom from a hub that predates them still parses
  activeDeviceRescanSeconds: optionalPositiveInt.optional(),
  unresolvedRetrySeconds: optionalPositiveInt.optional(),
  snmpProbeSeconds: optionalPositiveInt.optional(),
  stateRefreshSeconds: optionalPositiveInt.optional(),
  stateTtlSeconds: optionalPositiveInt.optional(),
  halfOpenCooldownSeconds: optionalPositiveInt.optional(),
  targetRefreshSeconds: optionalPositiveInt.optional(),
  degradeAfter: optionalPositiveInt.optional(),
  unauthorizedAfter: optionalPositiveInt.optional(),
  suspendAfter: optionalPositiveInt.optional(),
  recoverSuccesses: optionalPositiveInt.optional(),
  redfishHostConcurrency: optionalPositiveInt.optional(),
  ipmiHostConcurrency: optionalPositiveInt.optional(),
  probeTimeoutSeconds: optionalPositiveInt.optional(),
  // strings, not the enum, so a source added by a newer hub does not fail the whole atom
  disabledSources: z.array(z.string()).optional(),
  remoteWrite: z.string().nullable().optional(),
  agentIntervalSeconds: optionalPositiveInt.optional(),
  flushIntervalSeconds: optionalPositiveInt.optional(),
  metricBatchSize: optionalPositiveInt.optional(),
  metricBufferLimit: optionalPositiveInt.optional(),
  ext: z.record(z.string(), telegrafExtValueSchema).nullable().optional(),
  addendum: z.string().nullable(),
  pausedDeviceIds: z.array(z.string().min(1)),
});

export type ZoneTelegrafConfig = z.infer<typeof zoneTelegrafConfigSchema>;

export const TELEGRAF_ZONE_CONFIG_KEY = 'config:telegraf';

// the hub publishes on this zone-prefixed queue's event stream; every zone controller's QueueEvents reads it,
// so one publish reaches every zone controller in the zone (a job would reach only one worker)
export const MONITORING_EVENTS_QUEUE = 'monitoring';
export const TELEGRAF_CONFIG_CHANGED_EVENT = 'telegraf.config.changed';
// a device's telemetry or secret atom changed; zone controllers drop what they resolved for these devices and read again.
// stream fields are strings, so the ids travel comma-joined
export const TELEGRAF_DEVICES_CHANGED_EVENT = 'telegraf.devices.changed';
export const telegrafDevicesChangedEventSchema = z.object({
  device_ids: z.string().transform((ids) => ids.split(',').filter((id) => id !== '')),
});
