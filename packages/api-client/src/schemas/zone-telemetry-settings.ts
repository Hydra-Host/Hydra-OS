import { z } from 'zod';

const intervalSeconds = (what: string) =>
  z
    .number()
    .int()
    .min(10)
    .max(86_400)
    .nullable()
    .describe(`Telegraf ${what} collection interval in seconds (10s to 1 day). Null uses the default.`);

// the zone controller and process knobs default to null so a client that predates them still saves
const nullableInt = (min: number, max: number) => z.number().int().min(min).max(max).nullable().default(null);

const bridgeSeconds = (min: number, max: number, what: string) =>
  nullableInt(min, max).describe(
    `${what} In seconds, ${min} to ${max}. Null or absent uses the zone controller env var, else the default.`,
  );

const processInt = (min: number, max: number, what: string) =>
  nullableInt(min, max).describe(
    `${what} Allowed: ${min} to ${max}. Null or absent uses the zone controller or telegraf-manager env var, else the default.`,
  );

// mirrors TELEGRAF_AGENT_SETTING_BOUNDS in @repo/monitoring-common
export const ZONE_TELEMETRY_AGENT_BOUNDS = {
  agentIntervalSeconds: { min: 1, max: 3600 },
  flushIntervalSeconds: { min: 1, max: 3600 },
  metricBatchSize: { min: 1, max: 100_000 },
  metricBufferLimit: { min: 100, max: 10_000_000 },
} as const;

const agentInt = (field: keyof typeof ZONE_TELEMETRY_AGENT_BOUNDS, what: string) => {
  const { min, max } = ZONE_TELEMETRY_AGENT_BOUNDS[field];
  return nullableInt(min, max).describe(
    `${what} Allowed: ${min} to ${max}. Null or absent uses the telegraf-manager env var, else the default.`,
  );
};

// mirrors TELEGRAF_COLLECTION_SOURCES in @repo/monitoring-common
export const ZONE_TELEMETRY_SOURCES = ['icmp', 'ipmi', 'redfish', 'snmp'] as const;
export const ZoneTelemetrySourceSchema = z.enum(ZONE_TELEMETRY_SOURCES);
export type ZoneTelemetrySource = z.infer<typeof ZoneTelemetrySourceSchema>;

// mirrors TELEGRAF_REMOTE_WRITE_MODES in @repo/monitoring-common
export const ZONE_TELEMETRY_REMOTE_WRITE_MODES = ['thanos', 'thanos+clickhouse', 'clickhouse'] as const;
export const ZONE_TELEMETRY_DEFAULT_REMOTE_WRITE = 'thanos';
export const ZoneTelemetryRemoteWriteSchema = z.enum(ZONE_TELEMETRY_REMOTE_WRITE_MODES);

export const ZoneTelemetryExtSchema = z
  .record(
    z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .describe('A telegraf [agent] option name in snake_case.'),
    z
      .union([z.string().max(256), z.number(), z.boolean()])
      .describe('The option value, written into the [agent] table as it is.'),
  )
  .refine((ext) => Object.keys(ext).length <= 32, 'At most 32 entries.');

export const ZoneTelemetrySettingsSchema = z.object({
  icmpIntervalSeconds: intervalSeconds('ICMP ping'),
  chassisStatusIntervalSeconds: intervalSeconds(
    'chassis status (server power, fault flags and BMC sensor readings, switch CPU)',
  ),
  sensorsIntervalSeconds: intervalSeconds('sensors (server sensors, CDU slow tier, switch ports and sensors)'),
  healthIntervalSeconds: intervalSeconds('health (server drives and NICs, switch system info and storage)'),
  inventoryIntervalSeconds: intervalSeconds('inventory (server identity, switch hardware inventory)'),
  pduSnmpIntervalSeconds: intervalSeconds('PDU SNMP'),
  cduIntervalSeconds: intervalSeconds('CDU leak, pump and PSU'),
  scrapeTimeoutSeconds: z
    .number()
    .int()
    .min(5)
    .max(600)
    .nullable()
    .describe(
      'Timeout in seconds for device-sensor scrapes; must be below every server interval. Null uses the default.',
    ),
  snmpTimeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(300)
    .nullable()
    .describe(
      'Timeout in seconds for each PDU and switch SNMP poll; must be below the PDU SNMP interval. Null uses the default.',
    ),
  pingCount: z.number().int().min(1).max(20).nullable().describe('ICMP packets per ping. Null uses the default.'),
  activeDeviceRescanSeconds: bridgeSeconds(
    60,
    86_400,
    'How often each zone controller rescans the zone for added or removed devices.',
  ),
  unresolvedRetrySeconds: bridgeSeconds(
    10,
    3600,
    'How soon a zone controller retries a device it could not resolve yet.',
  ),
  snmpProbeSeconds: bridgeSeconds(
    10,
    3600,
    'How often a zone controller checks each PDU and switch for SNMP reachability and credentials; sets its collection state.',
  ),
  stateRefreshSeconds: bridgeSeconds(
    30,
    3600,
    'How often a zone controller rewrites unchanged device states; must stay below the state TTL.',
  ),
  stateTtlSeconds: bridgeSeconds(
    60,
    86_400,
    'How long a device state lives without a refresh; past it the device shows as no_data.',
  ),
  halfOpenCooldownSeconds: bridgeSeconds(
    30,
    3600,
    'How long a throttled device waits before collection retries it one tier less severe.',
  ),
  targetRefreshSeconds: bridgeSeconds(
    60,
    86_400,
    'How long a zone controller reuses a resolved device target (role, addresses, credentials) before resolving it again.',
  ),
  degradeAfter: processInt(1, 20, 'Consecutive failures of any kind before a device is throttled to degraded.'),
  unauthorizedAfter: processInt(1, 20, 'Consecutive credential rejections before a device is marked unauthorized.'),
  suspendAfter: processInt(1, 20, 'Consecutive unreachable outcomes before a device is suspended.'),
  recoverSuccesses: processInt(1, 20, 'Consecutive successes before a throttled device returns to full collection.'),
  redfishHostConcurrency: processInt(1, 16, 'Concurrent Redfish requests per BMC.'),
  ipmiHostConcurrency: processInt(1, 8, 'Concurrent IPMI commands per BMC.'),
  probeTimeoutSeconds: processInt(
    1,
    120,
    'Timeout in seconds for one Redfish request in a sensor scrape; must be below the scrape timeout.',
  ),
  agentIntervalSeconds: agentInt('agentIntervalSeconds', 'Telegraf agent default collection interval in seconds.'),
  flushIntervalSeconds: agentInt('flushIntervalSeconds', 'How often telegraf sends its buffered metrics, in seconds.'),
  metricBatchSize: agentInt(
    'metricBatchSize',
    'Metrics telegraf sends in one write; must not be above the buffer limit, else telegraf-manager uses the buffer limit.',
  ),
  metricBufferLimit: agentInt(
    'metricBufferLimit',
    'Metrics telegraf keeps per output while writes fail; the oldest are dropped past it.',
  ),
  remoteWrite: ZoneTelemetryRemoteWriteSchema.nullable()
    .default(null)
    .describe(
      'Where telegraf sends metrics: thanos, thanos+clickhouse or clickhouse. If the zone controller job has no credentials for an output, telegraf-manager leaves it out, and sends to the configured output when none of the chosen ones is configured. Null or absent uses thanos.',
    ),
  ext: ZoneTelemetryExtSchema.nullable()
    .default(null)
    .describe(
      'Extra telegraf [agent] options, stored and sent to telegraf-manager as they are. telegraf-manager applies the options it knows and ignores the rest with a warning. Null or absent adds none.',
    ),
  disabledSources: z
    .array(ZoneTelemetrySourceSchema)
    .nullable()
    .default(null)
    .describe(
      'Collection protocols switched off for the zone: icmp, ipmi, redfish (BMCs and CDUs) or snmp (PDUs and switches). Null or absent collects everything.',
    ),
  addendum: z
    .string()
    .nullable()
    .describe(
      'Operator TOML appended to the zone telegraf config. Only allowlisted [[inputs.*]] tables are accepted; the hub caps its UTF-8 byte size and names the limit when exceeded.',
    ),
});

export type ZoneTelemetrySettings = z.infer<typeof ZoneTelemetrySettingsSchema>;

const defaultsShape: Record<
  Exclude<keyof ZoneTelemetrySettings, 'addendum' | 'disabledSources' | 'remoteWrite' | 'ext'>,
  z.ZodNumber
> = {
  icmpIntervalSeconds: z.number().int(),
  chassisStatusIntervalSeconds: z.number().int(),
  sensorsIntervalSeconds: z.number().int(),
  healthIntervalSeconds: z.number().int(),
  inventoryIntervalSeconds: z.number().int(),
  pduSnmpIntervalSeconds: z.number().int(),
  cduIntervalSeconds: z.number().int(),
  scrapeTimeoutSeconds: z.number().int(),
  snmpTimeoutSeconds: z.number().int(),
  pingCount: z.number().int(),
  activeDeviceRescanSeconds: z.number().int(),
  unresolvedRetrySeconds: z.number().int(),
  snmpProbeSeconds: z.number().int(),
  stateRefreshSeconds: z.number().int(),
  stateTtlSeconds: z.number().int(),
  halfOpenCooldownSeconds: z.number().int(),
  targetRefreshSeconds: z.number().int(),
  degradeAfter: z.number().int(),
  unauthorizedAfter: z.number().int(),
  suspendAfter: z.number().int(),
  recoverSuccesses: z.number().int(),
  redfishHostConcurrency: z.number().int(),
  ipmiHostConcurrency: z.number().int(),
  probeTimeoutSeconds: z.number().int(),
  agentIntervalSeconds: z.number().int(),
  flushIntervalSeconds: z.number().int(),
  metricBatchSize: z.number().int(),
  metricBufferLimit: z.number().int(),
};

export const ZoneTelemetryDefaultsSchema = z.object(defaultsShape);

export const ZoneTelemetrySettingsResponseSchema = z.object({
  settings: ZoneTelemetrySettingsSchema,
  defaults: ZoneTelemetryDefaultsSchema.describe('Values telegraf uses for any setting left null.'),
  allowedAddendumInputs: z.array(z.string()).describe('Telegraf input plugins the addendum may declare.'),
});

export type ZoneTelemetrySettingsResponse = z.infer<typeof ZoneTelemetrySettingsResponseSchema>;

// the roles the zone telegraf collects from; routers have no profile yet, patch panels and brushes are passive,
// and zone controllers do not monitor themselves. legacy NetworkSwitch devices are reported as Switch
export const ZONE_TELEMETRY_DEVICE_ROLES = ['Server', 'PDU', 'CDU', 'Switch'] as const;
export const ZoneTelemetryDeviceRoleSchema = z.enum(ZONE_TELEMETRY_DEVICE_ROLES);
export type ZoneTelemetryDeviceRole = z.infer<typeof ZoneTelemetryDeviceRoleSchema>;

export const ZONE_TELEMETRY_DEVICE_STATES = [
  'ok',
  'degraded',
  'credentials_rejected',
  'unreachable',
  'paused',
  'powered_off',
  'no_data',
] as const;
export const ZoneTelemetryDeviceStateSchema = z
  .enum(ZONE_TELEMETRY_DEVICE_STATES)
  .describe(
    'Collection state the owning zone controller last reported: ok, degraded (intermittent failures), credentials_rejected (BMC or SNMP v3 credentials refused, or a PDU with v3 credentials that only answers v2c), unreachable, paused, powered_off (a server switched off, which no zone controller collects) or no_data (no zone controller has reported the device recently).',
  );
export type ZoneTelemetryDeviceState = z.infer<typeof ZoneTelemetryDeviceStateSchema>;

export const ZoneTelemetryDeviceSchema = z.object({
  id: z.string(),
  name: z.string(),
  internalName: z.string().nullable(),
  role: ZoneTelemetryDeviceRoleSchema,
  monitoringPaused: z.boolean().describe('When true the zone telegraf collects nothing for this device.'),
  state: ZoneTelemetryDeviceStateSchema,
  stateSince: z.string().datetime().nullable().describe('When the device entered its reported state, if known.'),
});

export type ZoneTelemetryDevice = z.infer<typeof ZoneTelemetryDeviceSchema>;

export const ZoneTelemetryDevicesQuerySchema = z.object({
  search: z.string().trim().max(200).optional().describe('Case-insensitive match on name or internal name'),
  // legacy filter values stay accepted: NetworkSwitch reads as Switch, and Bridge matches no device
  role: z
    .enum([...ZONE_TELEMETRY_DEVICE_ROLES, 'NetworkSwitch', 'Bridge'])
    .transform((role): ZoneTelemetryDeviceRole | 'Bridge' => (role === 'NetworkSwitch' ? 'Switch' : role))
    .optional()
    .describe('Only devices of this role. Deprecated: NetworkSwitch is read as Switch, and Bridge matches none.'),
  state: ZoneTelemetryDeviceStateSchema.optional().describe('Only devices in this collection state'),
});

export const ZoneTelemetryDevicesResponseSchema = z.object({
  devices: z.array(ZoneTelemetryDeviceSchema),
  truncated: z.boolean().describe('More devices matched than were returned; narrow the search.'),
  counts: z
    .array(
      z.object({ role: ZoneTelemetryDeviceRoleSchema, state: ZoneTelemetryDeviceStateSchema, count: z.number().int() }),
    )
    .describe('Devices matching the search per role and state, before the role and state filters.'),
});

export const ZoneTelemetryDevicePauseSchema = z.object({ monitoringPaused: z.boolean() });
