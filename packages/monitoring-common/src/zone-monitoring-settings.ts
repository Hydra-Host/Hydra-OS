import { z } from 'zod';
import { DEVICE_MONITORING_STATE_TTL_SECONDS } from './device-monitoring-state';
import { DEFAULT_TIER_THRESHOLDS } from './monitoring-tier';
import { TELEGRAF_ADDENDUM_INPUTS, validateTelegrafAddendum } from './telegraf-addendum';
import {
  TELEGRAF_COLLECTION_SOURCES,
  TELEGRAF_DEFAULT_ACTIVE_DEVICE_RESCAN_SECONDS,
  TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS,
  TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS,
  TELEGRAF_DEFAULT_HALF_OPEN_COOLDOWN_SECONDS,
  TELEGRAF_DEFAULT_INTERVAL_SECONDS,
  TELEGRAF_DEFAULT_IPMI_HOST_CONCURRENCY,
  TELEGRAF_DEFAULT_METRIC_BATCH_SIZE,
  TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT,
  TELEGRAF_DEFAULT_PING_COUNT,
  TELEGRAF_DEFAULT_PROBE_TIMEOUT_SECONDS,
  TELEGRAF_DEFAULT_REDFISH_HOST_CONCURRENCY,
  TELEGRAF_DEFAULT_SCRAPE_TIMEOUT_SECONDS,
  TELEGRAF_DEFAULT_SNMP_PROBE_SECONDS,
  TELEGRAF_DEFAULT_SNMP_TIMEOUT_SECONDS,
  TELEGRAF_DEFAULT_STATE_REFRESH_SECONDS,
  TELEGRAF_DEFAULT_TARGET_REFRESH_SECONDS,
  TELEGRAF_DEFAULT_UNRESOLVED_RETRY_SECONDS,
  TELEGRAF_REMOTE_WRITE_MODES,
  telegrafExtValueSchema,
  type TelegrafCollectionSource,
  type TelegrafExtValue,
  type TelegrafRemoteWrite,
  type ZoneTelegrafConfig,
} from './zone-telegraf-config';

// row key in ZoneMonitoring per setting; adding a setting is a new entry here, not a migration
export const ZONE_MONITORING_KEYS = {
  icmpIntervalSeconds: 'telegraf.interval_seconds.icmp',
  chassisStatusIntervalSeconds: 'telegraf.interval_seconds.chassis_status',
  sensorsIntervalSeconds: 'telegraf.interval_seconds.sensors',
  healthIntervalSeconds: 'telegraf.interval_seconds.health',
  inventoryIntervalSeconds: 'telegraf.interval_seconds.inventory',
  pduSnmpIntervalSeconds: 'telegraf.interval_seconds.pdu_snmp',
  cduIntervalSeconds: 'telegraf.interval_seconds.cdu',
  scrapeTimeoutSeconds: 'telegraf.scrape_timeout_seconds',
  snmpTimeoutSeconds: 'telegraf.snmp_timeout_seconds',
  pingCount: 'telegraf.ping_count',
  activeDeviceRescanSeconds: 'telegraf.bridge.active_device_rescan_seconds',
  unresolvedRetrySeconds: 'telegraf.bridge.unresolved_retry_seconds',
  snmpProbeSeconds: 'telegraf.bridge.snmp_probe_seconds',
  stateRefreshSeconds: 'telegraf.bridge.state_refresh_seconds',
  stateTtlSeconds: 'telegraf.bridge.state_ttl_seconds',
  halfOpenCooldownSeconds: 'telegraf.bridge.half_open_cooldown_seconds',
  targetRefreshSeconds: 'telegraf.bridge.target_refresh_seconds',
  degradeAfter: 'telegraf.tier.degrade_after',
  unauthorizedAfter: 'telegraf.tier.unauthorized_after',
  suspendAfter: 'telegraf.tier.suspend_after',
  recoverSuccesses: 'telegraf.tier.recover_successes',
  redfishHostConcurrency: 'telegraf.manager.redfish_host_concurrency',
  ipmiHostConcurrency: 'telegraf.manager.ipmi_host_concurrency',
  probeTimeoutSeconds: 'telegraf.manager.probe_timeout_seconds',
  agentIntervalSeconds: 'telegraf.agent.interval_seconds',
  flushIntervalSeconds: 'telegraf.agent.flush_interval_seconds',
  metricBatchSize: 'telegraf.agent.metric_batch_size',
  metricBufferLimit: 'telegraf.agent.metric_buffer_limit',
  remoteWrite: 'telegraf.remote_write',
  ext: 'telegraf.ext',
  disabledSources: 'telegraf.disabled_sources',
  addendum: 'telegraf.addendum',
} as const;

type SettingField = keyof typeof ZONE_MONITORING_KEYS;
type NumericField = Exclude<SettingField, 'addendum' | 'disabledSources' | 'remoteWrite' | 'ext'>;

// mirrors the api-client ZoneTelemetrySettings; the hub and admin services assign one to the other, so a drift fails typecheck
export type ZoneMonitoringSettings = { [K in NumericField]: number | null } & {
  addendum: string | null;
  disabledSources: TelegrafCollectionSource[] | null;
  remoteWrite: TelegrafRemoteWrite | null;
  ext: Record<string, TelegrafExtValue> | null;
};

const SETTING_FIELDS = Object.keys(ZONE_MONITORING_KEYS).filter((field): field is SettingField =>
  Object.hasOwn(ZONE_MONITORING_KEYS, field),
);

const FIELD_BY_KEY = new Map<string, SettingField>(SETTING_FIELDS.map((field) => [ZONE_MONITORING_KEYS[field], field]));

const intValue = z.number().int();
const sourcesValue = z.array(z.unknown());
const sourceValue = z.enum(TELEGRAF_COLLECTION_SOURCES);
const remoteWriteValue = z.enum(TELEGRAF_REMOTE_WRITE_MODES);
const extValue = z.record(z.string(), z.unknown());

export const EMPTY_ZONE_MONITORING_SETTINGS: ZoneMonitoringSettings = {
  icmpIntervalSeconds: null,
  chassisStatusIntervalSeconds: null,
  sensorsIntervalSeconds: null,
  healthIntervalSeconds: null,
  inventoryIntervalSeconds: null,
  pduSnmpIntervalSeconds: null,
  cduIntervalSeconds: null,
  scrapeTimeoutSeconds: null,
  snmpTimeoutSeconds: null,
  pingCount: null,
  activeDeviceRescanSeconds: null,
  unresolvedRetrySeconds: null,
  snmpProbeSeconds: null,
  stateRefreshSeconds: null,
  stateTtlSeconds: null,
  halfOpenCooldownSeconds: null,
  targetRefreshSeconds: null,
  degradeAfter: null,
  unauthorizedAfter: null,
  suspendAfter: null,
  recoverSuccesses: null,
  redfishHostConcurrency: null,
  ipmiHostConcurrency: null,
  probeTimeoutSeconds: null,
  agentIntervalSeconds: null,
  flushIntervalSeconds: null,
  metricBatchSize: null,
  metricBufferLimit: null,
  remoteWrite: null,
  ext: null,
  addendum: null,
  disabledSources: null,
};

export const ZONE_MONITORING_DEFAULTS: Readonly<Record<NumericField, number>> = {
  icmpIntervalSeconds: TELEGRAF_DEFAULT_INTERVAL_SECONDS.icmp,
  chassisStatusIntervalSeconds: TELEGRAF_DEFAULT_INTERVAL_SECONDS.chassis_status,
  sensorsIntervalSeconds: TELEGRAF_DEFAULT_INTERVAL_SECONDS.sensors,
  healthIntervalSeconds: TELEGRAF_DEFAULT_INTERVAL_SECONDS.health,
  inventoryIntervalSeconds: TELEGRAF_DEFAULT_INTERVAL_SECONDS.inventory,
  pduSnmpIntervalSeconds: TELEGRAF_DEFAULT_INTERVAL_SECONDS.pdu_snmp,
  cduIntervalSeconds: TELEGRAF_DEFAULT_INTERVAL_SECONDS.cdu,
  scrapeTimeoutSeconds: TELEGRAF_DEFAULT_SCRAPE_TIMEOUT_SECONDS,
  snmpTimeoutSeconds: TELEGRAF_DEFAULT_SNMP_TIMEOUT_SECONDS,
  pingCount: TELEGRAF_DEFAULT_PING_COUNT,
  activeDeviceRescanSeconds: TELEGRAF_DEFAULT_ACTIVE_DEVICE_RESCAN_SECONDS,
  unresolvedRetrySeconds: TELEGRAF_DEFAULT_UNRESOLVED_RETRY_SECONDS,
  snmpProbeSeconds: TELEGRAF_DEFAULT_SNMP_PROBE_SECONDS,
  stateRefreshSeconds: TELEGRAF_DEFAULT_STATE_REFRESH_SECONDS,
  stateTtlSeconds: DEVICE_MONITORING_STATE_TTL_SECONDS,
  halfOpenCooldownSeconds: TELEGRAF_DEFAULT_HALF_OPEN_COOLDOWN_SECONDS,
  targetRefreshSeconds: TELEGRAF_DEFAULT_TARGET_REFRESH_SECONDS,
  ...DEFAULT_TIER_THRESHOLDS,
  redfishHostConcurrency: TELEGRAF_DEFAULT_REDFISH_HOST_CONCURRENCY,
  ipmiHostConcurrency: TELEGRAF_DEFAULT_IPMI_HOST_CONCURRENCY,
  probeTimeoutSeconds: TELEGRAF_DEFAULT_PROBE_TIMEOUT_SECONDS,
  agentIntervalSeconds: TELEGRAF_DEFAULT_AGENT_INTERVAL_SECONDS,
  flushIntervalSeconds: TELEGRAF_DEFAULT_FLUSH_INTERVAL_SECONDS,
  metricBatchSize: TELEGRAF_DEFAULT_METRIC_BATCH_SIZE,
  metricBufferLimit: TELEGRAF_DEFAULT_METRIC_BUFFER_LIMIT,
};

export function zoneMonitoringResponse(settings: ZoneMonitoringSettings) {
  return { settings, defaults: ZONE_MONITORING_DEFAULTS, allowedAddendumInputs: [...TELEGRAF_ADDENDUM_INPUTS] };
}

// unknown keys (a newer hub's settings) and malformed values are skipped, leaving the default in place
export function settingsFromRows(rows: ReadonlyArray<{ key: string; value: unknown }>): ZoneMonitoringSettings {
  const settings = { ...EMPTY_ZONE_MONITORING_SETTINGS };
  for (const { key, value } of rows) {
    const field = FIELD_BY_KEY.get(key);
    if (field === undefined) continue;
    if (field === 'addendum') {
      if (typeof value === 'string') settings.addendum = value;
    } else if (field === 'remoteWrite') {
      const parsed = remoteWriteValue.safeParse(value);
      if (parsed.success) settings.remoteWrite = parsed.data;
    } else if (field === 'ext') {
      settings.ext = extFrom(value);
    } else if (field === 'disabledSources') {
      // keep the sources this version knows and ignore a newer hub's, the same stance the atom takes
      const parsed = sourcesValue.safeParse(value);
      const known = parsed.success
        ? parsed.data.flatMap((member) => {
            const source = sourceValue.safeParse(member);
            return source.success ? [source.data] : [];
          })
        : [];
      if (known.length > 0) settings.disabledSources = known;
    } else {
      const parsed = intValue.safeParse(value);
      if (parsed.success) settings[field] = parsed.data;
    }
  }
  return settings;
}

function extFrom(value: unknown): Record<string, TelegrafExtValue> | null {
  const parsed = extValue.safeParse(value);
  if (!parsed.success) return null;
  const kept = Object.entries(parsed.data).flatMap(([key, entry]) => {
    const valid = telegrafExtValueSchema.safeParse(entry);
    return valid.success ? [[key, valid.data] as const] : [];
  });
  return kept.length > 0 ? Object.fromEntries(kept) : null;
}

type RowValue = number | string | string[] | Record<string, TelegrafExtValue>;

// null settings have no row, so a save is upserts for set fields plus deletes for cleared ones
export function settingsToRowChanges(settings: ZoneMonitoringSettings): {
  upserts: Array<{ key: string; value: RowValue }>;
  deletes: string[];
} {
  const upserts: Array<{ key: string; value: RowValue }> = [];
  const deletes: string[] = [];
  for (const field of SETTING_FIELDS) {
    const key = ZONE_MONITORING_KEYS[field];
    const value = settings[field];
    if (value === null) deletes.push(key);
    else upserts.push({ key, value });
  }
  return { upserts, deletes };
}

// a blank addendum and an empty source list save as null; problems are the cross-field rules a per-field schema cannot express
export function checkZoneMonitoringSettings(body: ZoneMonitoringSettings): {
  settings: ZoneMonitoringSettings;
  problems: string[];
} {
  const disabled = body.disabledSources === null ? [] : [...new Set(body.disabledSources)].sort();
  const settings = {
    ...body,
    addendum: body.addendum?.trim() ? body.addendum : null,
    disabledSources: disabled.length > 0 ? disabled : null,
    ext: body.ext && Object.keys(body.ext).length > 0 ? body.ext : null,
  };
  const problems = [...timeoutProblems(settings), ...agentProblems(settings)];
  if (settings.addendum !== null) {
    const result = validateTelegrafAddendum(settings.addendum);
    if ('errors' in result) problems.push(...result.errors.map((error) => `addendum: ${error}`));
  }
  return { settings, problems };
}

// icmp is a ping and pdu_snmp has its own timeout; a cdu scrape ends within a few manager probe timeouts,
// so the scrape timeout above its 60s tier is only a backstop
type UnscrapedSetting =
  | 'icmpIntervalSeconds'
  | 'pduSnmpIntervalSeconds'
  | 'cduIntervalSeconds'
  | 'scrapeTimeoutSeconds'
  | 'snmpTimeoutSeconds'
  | 'pingCount'
  | 'activeDeviceRescanSeconds'
  | 'unresolvedRetrySeconds'
  | 'snmpProbeSeconds'
  | 'stateRefreshSeconds'
  | 'stateTtlSeconds'
  | 'halfOpenCooldownSeconds'
  | 'targetRefreshSeconds'
  | 'degradeAfter'
  | 'unauthorizedAfter'
  | 'suspendAfter'
  | 'recoverSuccesses'
  | 'redfishHostConcurrency'
  | 'ipmiHostConcurrency'
  | 'probeTimeoutSeconds'
  | 'agentIntervalSeconds'
  | 'flushIntervalSeconds'
  | 'metricBatchSize'
  | 'metricBufferLimit';

// a scrape still running when the next interval fires is skipped by telegraf, so a timeout at or above
// the interval silently halves collection.
function timeoutProblems(body: ZoneMonitoringSettings): string[] {
  const defaults = ZONE_MONITORING_DEFAULTS;
  const problems: string[] = [];
  const scrapeTimeout = body.scrapeTimeoutSeconds ?? defaults.scrapeTimeoutSeconds;
  const serverIntervals = {
    chassisStatusIntervalSeconds: body.chassisStatusIntervalSeconds ?? defaults.chassisStatusIntervalSeconds,
    sensorsIntervalSeconds: body.sensorsIntervalSeconds ?? defaults.sensorsIntervalSeconds,
    healthIntervalSeconds: body.healthIntervalSeconds ?? defaults.healthIntervalSeconds,
    inventoryIntervalSeconds: body.inventoryIntervalSeconds ?? defaults.inventoryIntervalSeconds,
  } satisfies Record<Exclude<NumericField, UnscrapedSetting>, number>;
  for (const [field, interval] of Object.entries(serverIntervals)) {
    if (scrapeTimeout >= interval) {
      problems.push(`scrapeTimeoutSeconds (${scrapeTimeout}) must be below ${field} (${interval})`);
    }
  }
  const probeTimeout = body.probeTimeoutSeconds ?? defaults.probeTimeoutSeconds;
  if (probeTimeout >= scrapeTimeout) {
    problems.push(`probeTimeoutSeconds (${probeTimeout}) must be below scrapeTimeoutSeconds (${scrapeTimeout})`);
  }
  const snmpTimeout = body.snmpTimeoutSeconds ?? defaults.snmpTimeoutSeconds;
  const pduInterval = body.pduSnmpIntervalSeconds ?? defaults.pduSnmpIntervalSeconds;
  if (snmpTimeout >= pduInterval) {
    problems.push(`snmpTimeoutSeconds (${snmpTimeout}) must be below pduSnmpIntervalSeconds (${pduInterval})`);
  }
  // a state that expires before its refresh flaps to no_data between writes
  const stateRefresh = body.stateRefreshSeconds ?? defaults.stateRefreshSeconds;
  const stateTtl = body.stateTtlSeconds ?? defaults.stateTtlSeconds;
  if (stateRefresh >= stateTtl) {
    problems.push(`stateRefreshSeconds (${stateRefresh}) must be below stateTtlSeconds (${stateTtl})`);
  }
  return problems;
}

function agentProblems(body: ZoneMonitoringSettings): string[] {
  const batch = body.metricBatchSize;
  const buffer = body.metricBufferLimit;
  return typeof batch === 'number' && typeof buffer === 'number' && batch > buffer
    ? [`metricBatchSize (${batch}) must not be above metricBufferLimit (${buffer})`]
    : [];
}

export function telegrafAtomFrom(settings: ZoneMonitoringSettings, pausedDeviceIds: string[]): ZoneTelegrafConfig {
  return {
    intervalsSeconds: {
      icmp: settings.icmpIntervalSeconds,
      chassis_status: settings.chassisStatusIntervalSeconds,
      sensors: settings.sensorsIntervalSeconds,
      health: settings.healthIntervalSeconds,
      inventory: settings.inventoryIntervalSeconds,
      pdu_snmp: settings.pduSnmpIntervalSeconds,
      cdu: settings.cduIntervalSeconds,
    },
    scrapeTimeoutSeconds: settings.scrapeTimeoutSeconds,
    snmpTimeoutSeconds: settings.snmpTimeoutSeconds,
    pingCount: settings.pingCount,
    activeDeviceRescanSeconds: settings.activeDeviceRescanSeconds,
    unresolvedRetrySeconds: settings.unresolvedRetrySeconds,
    snmpProbeSeconds: settings.snmpProbeSeconds,
    stateRefreshSeconds: settings.stateRefreshSeconds,
    stateTtlSeconds: settings.stateTtlSeconds,
    halfOpenCooldownSeconds: settings.halfOpenCooldownSeconds,
    targetRefreshSeconds: settings.targetRefreshSeconds,
    degradeAfter: settings.degradeAfter,
    unauthorizedAfter: settings.unauthorizedAfter,
    suspendAfter: settings.suspendAfter,
    recoverSuccesses: settings.recoverSuccesses,
    redfishHostConcurrency: settings.redfishHostConcurrency,
    ipmiHostConcurrency: settings.ipmiHostConcurrency,
    probeTimeoutSeconds: settings.probeTimeoutSeconds,
    agentIntervalSeconds: settings.agentIntervalSeconds,
    flushIntervalSeconds: settings.flushIntervalSeconds,
    metricBatchSize: settings.metricBatchSize,
    metricBufferLimit: settings.metricBufferLimit,
    remoteWrite: settings.remoteWrite,
    ext: settings.ext,
    disabledSources: settings.disabledSources ?? [],
    addendum: settings.addendum,
    pausedDeviceIds,
  };
}

// A caller without an atom writer asks the hub (the sole atom writer) to publish a zone it changed.
export const TELEGRAF_CONFIG_PUBLISH_QUEUE = 'telegraf-config-publish';
export const TELEGRAF_CONFIG_PUBLISH_JOB = 'publish-zone';
export const telegrafConfigPublishJobSchema = z.object({ zoneId: z.string().min(1) });
// A caller that writes telemetry atoms itself but has no event producer asks the hub to announce its changes.
export const TELEGRAF_DEVICES_CHANGED_JOB = 'announce-devices';
export const telegrafDevicesChangedJobSchema = z.object({
  zoneId: z.string().min(1),
  deviceIds: z.array(z.string().min(1)).min(1),
});
