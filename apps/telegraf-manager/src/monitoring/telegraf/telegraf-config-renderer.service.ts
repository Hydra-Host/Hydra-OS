// Devices sorted by device_id (string sort, NOT numeric) for byte-identical output — the writer's hash-based change detection relies on it.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  BRIDGE_CREDENTIALS_TOKEN_HEADER,
  CHASSIS_STATUS_MEASUREMENTS,
  ICMP_ADDRESS_FAMILIES,
  KIND_PDU,
  KIND_SWITCH,
  TELEGRAF_DEFAULT_PING_COUNT,
  TELEGRAF_DEFAULT_SCRAPE_TIMEOUT_SECONDS,
  TELEGRAF_DEFAULT_SNMP_TIMEOUT_SECONDS,
  isIpLiteral,
  type IcmpAddressFamily,
  type SnmpV3Params,
  type TargetDevice,
  type TelegrafIntervalGroup,
} from '@repo/monitoring-common';
import * as nunjucks from 'nunjucks';

import { resolveAssetsDir } from '../../config/telegraf-manager.config';
import { logWarning } from '../../logger';
import { CDU_TIER_GROUPS, cduMeasurements, type CduMeasurementEntry } from '../common/cdu-scrape-plan.service';
import { defaultVendorHints, type VendorHints } from '../common/device-vendor-hints';
import {
  IPMI_CHASSIS_MEASUREMENTS,
  IPMI_GAP_FILL_MEASUREMENTS,
  IPMI_INVENTORY_MEASUREMENTS,
  type IpmiMeasurement,
} from '../common/ipmi-sensors';
import { ALL_MEASUREMENTS, INFO_MEASUREMENTS, buildGroupedScrapePlan } from '../common/scrape-plan.service';
import { CORRECTED_LABELS, RESOLVED_LABELS } from './resolved-labels';

import { PDU_PROFILES, pduProfileMetricNames } from './pdu-snmp-profiles';
import { SNMP_SECRET_STORE_ID, snmpSecretKey } from './snmp-secret-store';
import { STATIC_LABELS } from './static-labels';
import {
  SWITCH_METRIC_NAMES,
  SWITCH_SNMP_GROUPS,
  SWITCH_VENDOR_LABELS,
  type SwitchIntervalGroup,
} from './switch-snmp-profile';

const TEMPLATE_NAME = 'owned-devices.conf.njk';

// Exporter dimension label per SNMP table for index-synthesised row labels; mirrors the tag name on
// tables that read a name column so both paths land on the same label.
const DIMENSION_BY_TABLE: Readonly<Record<string, string>> = {
  pdu_phase: 'phase',
  pdu_branch: 'branch',
  pdu_outlet: 'outlet',
  pdu_inlet: 'inlet',
  pdu_line: 'line',
  pdu_sensor: 'sensor',
};

export interface RowLabelProcessor {
  vendor: string;
  measurement: string;
  dimension: string;
  pattern: string;
  replacement: string;
}

// `suffix` completes the status_/loss_/response_time_ field names; the _api tail on ipmi/private
// (and its absence on public) matches the exporter.
const ICMP_SUFFIX_BY_FAMILY: Readonly<Record<IcmpAddressFamily, string>> = {
  ipmi: 'ipmi_address_api',
  private: 'private_address_api',
  public: 'public_address',
};
export const ICMP_FAMILIES: ReadonlyArray<{ family: IcmpAddressFamily; suffix: string }> = ICMP_ADDRESS_FAMILIES.map(
  (family) => ({ family, suffix: ICMP_SUFFIX_BY_FAMILY[family] }),
);

export const ICMP_METRIC_NAMES: ReadonlyArray<string> = ICMP_FAMILIES.flatMap((fam) =>
  ['status', 'loss', 'response_time'].map((kind) => `icmp_${kind}_${fam.suffix}`),
);

// Derived from ALL_MEASUREMENTS so the template can't drift; per-GPU tag is `gpu`, as the exporter emits it.
export const GPU_MEASUREMENTS: ReadonlyArray<string> = ALL_MEASUREMENTS.filter((m) => m.startsWith('gpu_'));
// psu_total_*, bmc_chassis_power_watts and the IPMI chassis-status flags carry no per-component
// dimension. drive_fault especially: it is one whole-chassis field, so its drive_ prefix must not earn a per-drive tag.
const CHASSIS_WIDE = (m: string): boolean =>
  m.startsWith('psu_total_') || m === 'bmc_chassis_power_watts' || CHASSIS_STATUS_MEASUREMENTS.includes(m);
function dimensionOf(name: string): string | null {
  if (CHASSIS_WIDE(name)) return null;
  // cpu_temperature_celsius and fan_speed_rpm carry a socket/fan ordinal, not a sensor name —
  // the exporter's own dimension for each (verified against the live series).
  if (name.startsWith('cpu_')) return 'cpu';
  if (name.startsWith('fan_')) return 'fan';
  if (name.startsWith('drive_')) return 'drive';
  if (name.startsWith('nic_')) return 'nic';
  if (name.startsWith('psu_')) return 'psu';
  if (name.startsWith('nvswitch_')) return 'nvswitch';
  return null;
}
export const COMPONENT_MEASUREMENTS: ReadonlyArray<{ name: string; dimension: string }> = ALL_MEASUREMENTS.flatMap(
  (name) => {
    const dimension = dimensionOf(name);
    return dimension === null ? [] : [{ name, dimension }];
  },
);
export const CHASSIS_MEASUREMENTS: ReadonlyArray<string> = ALL_MEASUREMENTS.filter(
  (m) => !m.startsWith('gpu_') && dimensionOf(m) === null && !CHASSIS_WIDE(m),
);
/** Chassis-wide gauges with no dimension label at all. */
export const UNTAGGED_MEASUREMENTS: ReadonlyArray<string> = ALL_MEASUREMENTS.filter(CHASSIS_WIDE);
const SENSOR_MEASUREMENTS: ReadonlyArray<string> = [
  ...ALL_MEASUREMENTS,
  // The info measurements join to <name>_info, which is what the catalog keys on.
  ...INFO_MEASUREMENTS.map((m) => `${m}_info`),
];

export const INTERNAL_METRIC_NAMES: readonly string[] = [
  'internal_agent_gather_errors',
  'internal_agent_gather_timeouts',
  'internal_agent_metrics_dropped',
  'internal_agent_metrics_gathered',
  'internal_agent_metrics_rejected',
  'internal_agent_metrics_written',
  'internal_agent_write_errors',
  'internal_gather_errors',
  'internal_write_buffer_limit',
  'internal_write_buffer_size',
  'internal_write_errors',
  'internal_write_metrics_dropped',
  'internal_write_metrics_rejected',
  'internal_write_metrics_written',
];

export const X509_FIELDS: readonly string[] = ['expiry', 'enddate'];
export const X509_METRIC_NAMES: readonly string[] = X509_FIELDS.map((field) => `x509_cert_${field}`);

const ipmiSeriesName = (m: IpmiMeasurement): string => (m.field === 'info' ? `${m.name}_info` : m.name);

/** Every series name this config may send to remote write; the gate processor drops any other name. */
export function allowedSeriesNames(devices: Iterable<OwnedDevice>): string[] {
  const list = [...devices];
  const names = new Set<string>([...INTERNAL_METRIC_NAMES, ...X509_METRIC_NAMES]);
  const add = (more: Iterable<string>): void => {
    for (const name of more) names.add(name);
  };
  if (list.length > 0) {
    add(ICMP_METRIC_NAMES);
    add(SENSOR_MEASUREMENTS);
    add(['bmc_auth_ok']);
    add(
      [...IPMI_CHASSIS_MEASUREMENTS, ...IPMI_GAP_FILL_MEASUREMENTS, ...IPMI_INVENTORY_MEASUREMENTS].map(ipmiSeriesName),
    );
  }
  if (list.some((device) => device.kind === 'cdu'))
    add(cduMeasurements().map((m) => (m.info ? `${m.name}_info` : m.name)));
  if (list.some(rendersSwitchSnmp)) add(SWITCH_METRIC_NAMES);
  for (const device of list) {
    const profile = pduProfileFor(device);
    if (profile !== null) add(pduProfileMetricNames(profile));
  }
  return [...names].sort();
}

export const SERVER_GROUPS = [
  'chassis_status',
  'sensors',
  'health',
  'inventory',
] as const satisfies readonly TelegrafIntervalGroup[];
export type ServerGroup = (typeof SERVER_GROUPS)[number];

// One populated path per array so every sub-builder emits its measurement names; names are
// count-independent, so one synthetic device yields the full name set per tier.
const GROUP_PROBE_HINTS: VendorHints = {
  ...defaultVendorHints(),
  gpuCount: 1,
  nvswitchChassisIds: ['1'],
  gpuProcessorPaths: ['/redfish/v1/Systems/1/Processors/GPU1'],
  gpuTempSensorPaths: ['/redfish/v1/Chassis/1/Sensors/GPU1_Temp'],
  cpuProcessorPaths: ['/redfish/v1/Systems/1/Processors/CPU1'],
  drivePaths: ['/redfish/v1/Systems/1/Storage/C/Drives/D1'],
  nicPaths: ['/redfish/v1/Systems/1/EthernetInterfaces/N1'],
};

// measurement -> tier, from buildGroupedScrapePlan so the render partition can't drift from the
// probe grouping. Chassis-status flags come from the IPMI reader (no probe), so pinned here.
function buildMeasurementGroupMap(): ReadonlyMap<string, ServerGroup> {
  const map = new Map<string, ServerGroup>();
  for (const name of CHASSIS_STATUS_MEASUREMENTS) map.set(name, 'chassis_status');
  const grouped = buildGroupedScrapePlan(GROUP_PROBE_HINTS);
  for (const tier of ['sensors', 'health', 'inventory'] as const) {
    for (const probe of grouped[tier]) {
      for (const extract of probe.extracts) {
        if (!map.has(extract.measurement)) map.set(extract.measurement, tier);
      }
    }
  }
  return map;
}
const MEASUREMENT_GROUP = buildMeasurementGroupMap();
export function groupOfMeasurement(name: string): ServerGroup {
  return MEASUREMENT_GROUP.get(name) ?? 'sensors';
}

// Derived from buildCduScrapePlan() so a new CDU probe can't be silently dropped from the template.
const CDU_TIERS: ReadonlyArray<{ group: ServerGroup; interval: RenderGroup; measurements: CduMeasurementEntry[] }> = [
  { group: CDU_TIER_GROUPS.fast, interval: 'cdu', measurements: cduMeasurements('fast') },
  { group: CDU_TIER_GROUPS.slow, interval: 'sensors', measurements: cduMeasurements('slow') },
];

function pduProfileFor(device: OwnedDevice) {
  return pduProfileByKey(device.pdu_profile);
}

function pduProfileByKey(key: string | null | undefined) {
  return key != null && Object.hasOwn(PDU_PROFILES, key) ? PDU_PROFILES[key] : null;
}

// Deduplicated to once per (vendor, table): processors are global to the config, so rendering
// per device would emit identical blocks.
export function rowLabelProcessors(devices: Iterable<OwnedDevice>): RowLabelProcessor[] {
  const seen = new Map<string, RowLabelProcessor>();
  for (const device of devices) {
    const profile = pduProfileFor(device);
    if (profile === null) continue;
    for (const table of profile.tables) {
      if (table.row_label === undefined) continue;
      const dimension = DIMENSION_BY_TABLE[table.name];
      if (dimension === undefined) continue;
      seen.set(`${profile.vendor} ${table.name}`, {
        vendor: profile.vendor,
        measurement: table.name,
        dimension,
        pattern: table.row_label.pattern,
        replacement: table.row_label.replacement,
      });
    }
  }
  return [...seen].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, rule]) => rule);
}

export interface UnitRowProcessor {
  vendor: string;
  measurement: string;
  dimension: string;
  noun: string;
  drop_when_negative: string[];
}

/** One rPDU2 unit-row labeler per (vendor, table) the config polls. */
export function unitRowProcessors(devices: Iterable<OwnedDevice>): UnitRowProcessor[] {
  const seen = new Map<string, UnitRowProcessor>();
  for (const device of devices) {
    const profile = pduProfileFor(device);
    if (profile === null) continue;
    for (const table of profile.tables) {
      if (table.unit_row === undefined) continue;
      const dimension = DIMENSION_BY_TABLE[table.name];
      if (dimension === undefined)
        throw new Error(`pdu table ${table.name} has unit_row but no DIMENSION_BY_TABLE entry`);
      seen.set(`${profile.vendor} ${table.name}`, {
        vendor: profile.vendor,
        measurement: table.name,
        dimension,
        noun: table.unit_row,
        drop_when_negative: table.fields.filter((field) => field.drop_when_negative === true).map((f) => f.name),
      });
    }
  }
  return [...seen].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, rule]) => rule);
}

// Scoped to what this config emits (embedded in the starlark; unused entries bloat owned.conf). The
// starlark falls back measurement_field -> measurement for both SNMP tables and device-sensors.
export function staticLabelMap(devices: Iterable<OwnedDevice>): Record<string, Record<string, string>> {
  const list = [...devices];
  const wanted = new Map<string, Readonly<Record<string, string>>>();
  const want = (name: string): void => {
    const labels = STATIC_LABELS[name];
    // Merge order (last wins): RESOLVED_LABELS → STATIC_LABELS → CORRECTED_LABELS.
    // CORRECTED_LABELS also patches catalog-absent measurements (e.g. bmc_board_temperature_celsius).
    const resolved = RESOLVED_LABELS[name];
    const corrected = CORRECTED_LABELS[name];
    if (labels === undefined && corrected === undefined) return;
    wanted.set(name, { ...resolved, ...labels, ...corrected });
  };

  if (list.length > 0) {
    for (const name of ICMP_METRIC_NAMES) want(name);
    for (const name of SENSOR_MEASUREMENTS) want(name);
  }
  if (list.some(rendersSwitchSnmp)) for (const name of SWITCH_METRIC_NAMES) want(name);
  // the catalog pins a pdu name to the one vendor that first emitted it; the input already tags each pdu with
  // its own profile's vendor, which a second vendor sharing the name must keep
  const wantPdu = (name: string): void => {
    want(name);
    const labels = wanted.get(name);
    if (labels !== undefined) {
      wanted.set(name, Object.fromEntries(Object.entries(labels).filter(([label]) => label !== 'vendor')));
    }
  };
  for (const device of list) {
    const profile = pduProfileFor(device);
    if (profile === null) continue;
    for (const name of pduProfileMetricNames(profile)) wantPdu(name);
  }
  const out: Record<string, Record<string, string>> = {};
  for (const [key, labels] of [...wanted].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    out[key] = { ...labels };
  }
  return out;
}

/** Measurements the static-label processor must be scoped to (namepass). */
export function staticLabelMeasurements(devices: Iterable<OwnedDevice>): string[] {
  const list = [...devices];
  const names = new Set<string>();
  if (list.length > 0) {
    names.add('icmp');
    for (const name of ALL_MEASUREMENTS) names.add(name);
    // namepass matches the MEASUREMENT, which for info points omits the _info suffix.
    for (const name of INFO_MEASUREMENTS) names.add(name);
  }
  if (list.some(rendersSwitchSnmp)) for (const name of SWITCH_METRIC_NAMES) names.add(name);
  for (const device of list) {
    const profile = pduProfileFor(device);
    if (profile === null) continue;
    if (profile.fields.length > 0) names.add('pdu');
    for (const table of profile.tables) names.add(table.name);
  }
  return [...names].sort();
}

// no snmp while the probe finds the device unreachable or, on v3, refusing its credentials
function snmpTierAllows(device: OwnedDevice): boolean {
  const tier = device.monitoring_tier ?? 'full';
  return tier !== 'suspended' && !(device.snmp_v3 != null && tier === 'unauthorized');
}

// a switch is polled only with its own secret and a known os profile
function rendersSwitchSnmp(device: OwnedDevice): boolean {
  return (
    device.kind === KIND_SWITCH &&
    device.switch_nos != null &&
    (device.snmp_v3 != null || device.snmp_community != null) &&
    snmpTierAllows(device)
  );
}

// the descriptor the zone controller pushes; the wire schema is the one definition of it
export type OwnedDevice = TargetDevice;

// a device is collected only under its internal name, its series' hostname
export function internalNameOf(device: OwnedDevice): string | null {
  return device.internal_name?.trim() || null;
}

export type RenderGroup = TelegrafIntervalGroup;

export interface RenderConfig {
  // /ping (ICMP) target — stays the zone controller, which resolves the address + pings.
  zctrl_api_url: string;
  // /device/sensors target — the manager itself. Defaults to zctrl_api_url when unset.
  sensors_base_url?: string;
  poll_interval?: string;
  timeout?: string;
  // device/sensors scrapes fan out to dozens of BMC GETs (~68 on HGX), so they outlast the SNMP timeout.
  scrape_timeout?: string;
  // Per-tier scrape cadence; any tier absent falls back to poll_interval.
  intervals?: Partial<Record<RenderGroup, string>>;
  ping_count?: number;
  // validated, re-serialised operator TOML appended after the generated stanzas
  addendum?: string | null;
  // v3 devices whose passphrases the secret store holds; any other v3 device renders no SNMP input
  snmp_v3_ready?: readonly string[];
  snmp_secrets_revision?: string;
  // zone-disabled protocols; icmp and snmp drop out of the render, ipmi and redfish are skipped at collect time
  disabled_sources?: readonly string[];
}

// telegraf (gosnmp) names Reeder AES-256 AES256C, the variant the zone controller probe and old pysnmp
// implementation use
const TELEGRAF_PRIV_PROTOCOLS: Record<NonNullable<SnmpV3Params['priv_protocol']>, string> = {
  DES: 'DES',
  AES128: 'AES',
  AES256: 'AES256C',
};

const DEFAULT_POLL_INTERVAL = '30s';
const DEFAULT_TIMEOUT = `${TELEGRAF_DEFAULT_SNMP_TIMEOUT_SECONDS}s`;
export const DEFAULT_SCRAPE_TIMEOUT = `${TELEGRAF_DEFAULT_SCRAPE_TIMEOUT_SECONDS}s`;

interface CachedRenderer {
  env: nunjucks.Environment;
  template: string;
}

let cached: CachedRenderer | null = null;

function getRenderer(): CachedRenderer {
  if (cached !== null) return cached;
  const templatePath = join(resolveAssetsDir(), 'telegraf', TEMPLATE_NAME);
  // nunjucks trimBlocks doesn't strip the newline after `{# … #}` — pre-strip comment blocks or they leak blank lines into the output.
  const raw = readFileSync(templatePath, 'utf-8');
  const template = raw.replace(/\{#[\s\S]*?#\}\n?/g, '');
  const env = new nunjucks.Environment(null, {
    autoescape: false,
    trimBlocks: true,
    lstripBlocks: true,
    throwOnUndefined: true,
  });
  env.addFilter('jsonstr', jsonstr);
  env.addFilter('tomlstr', tomlstr);
  env.addFilter('tomljson', (value: unknown): string => tomlstr(JSON.stringify(value)));
  cached = { env, template };
  return cached;
}

export function resetTelegrafRendererForTests(): void {
  cached = null;
  warnedBadSnmpAddress.clear();
}

const warnedBadSnmpAddress = new Set<string>();

// telegraf takes an IPv6 agent address in brackets; null when the value is not an address literal
function snmpAgentOf(address: string | null | undefined): string | null {
  if (address == null || !isIpLiteral(address)) return null;
  return address.includes(':') ? `udp://[${address}]:161` : `udp://${address}:161`;
}

export function renderOwnedDevicesConf(devices: Iterable<OwnedDevice>, config: RenderConfig): string {
  const poll = config.poll_interval ?? DEFAULT_POLL_INTERVAL;
  const intervalOf = (group: RenderGroup): string => config.intervals?.[group] ?? poll;
  const renderConfig = {
    zctrl_api_url: config.zctrl_api_url,
    sensors_base_url: config.sensors_base_url ?? config.zctrl_api_url,
    poll_interval: poll,
    timeout: config.timeout ?? DEFAULT_TIMEOUT,
    scrape_timeout: config.scrape_timeout ?? DEFAULT_SCRAPE_TIMEOUT,
    ping_count: config.ping_count ?? TELEGRAF_DEFAULT_PING_COUNT,
  };
  const infoPairs = INFO_MEASUREMENTS.map((name) => ({ name, dimension: dimensionOf(name) ?? 'gpu' }));
  const baseServerGroups = SERVER_GROUPS.map((name) => ({
    name,
    interval: intervalOf(name),
    chassis: CHASSIS_MEASUREMENTS.filter((m) => groupOfMeasurement(m) === name),
    gpu: GPU_MEASUREMENTS.filter((m) => groupOfMeasurement(m) === name),
    untagged: UNTAGGED_MEASUREMENTS.filter((m) => groupOfMeasurement(m) === name),
    component: COMPONENT_MEASUREMENTS.filter((c) => groupOfMeasurement(c.name) === name),
    info: infoPairs.filter((i) => groupOfMeasurement(i.name) === name),
    ipmi:
      name === 'chassis_status'
        ? // the gap-fill readings are optional per device, so a server whose redfish supplies them sends none here
          [...IPMI_CHASSIS_MEASUREMENTS, ...IPMI_GAP_FILL_MEASUREMENTS]
        : name === 'inventory'
          ? IPMI_INVENTORY_MEASUREMENTS
          : [],
  }));

  const snmpReady = new Set(config.snmp_v3_ready ?? []);
  const icmpOn = !config.disabled_sources?.includes('icmp');
  const snmpOn = !config.disabled_sources?.includes('snmp');
  const switchIntervalOf = (group: SwitchIntervalGroup): string => intervalOf(group);
  const sorted = [...devices]
    .flatMap((device) => {
      const name = internalNameOf(device);
      return name ? [{ ...device, identity: escapeTelegrafDollar(name) }] : [];
    })
    .sort((a, b) => (a.device_id < b.device_id ? -1 : a.device_id > b.device_id ? 1 : 0))
    .map((device) => {
      const v3 = device.snmp_v3 ?? null;
      // the shared default is the one value left unescaped: telegraf is meant to expand it
      const community =
        device.snmp_community != null
          ? escapeTelegrafDollar(device.snmp_community)
          : device.kind === KIND_PDU && device.snmp_refused !== true
            ? '${PDU_SNMP_COMMUNITY}'
            : null;
      const snmpAgent = snmpAgentOf(device.bmc_ip);
      const polledOverSnmp = device.kind === KIND_PDU || device.kind === KIND_SWITCH;
      if (snmpAgent !== null) warnedBadSnmpAddress.delete(device.device_id);
      else if (polledOverSnmp && !warnedBadSnmpAddress.has(device.device_id)) {
        warnedBadSnmpAddress.add(device.device_id);
        logWarning(
          `device ${JSON.stringify(device.device_id)}: management address is not an IP literal, rendering no snmp input`,
          { appClassName: 'telegraf-config-renderer' },
        );
      }
      const nos = snmpOn && snmpAgent !== null && rendersSwitchSnmp(device) ? (device.switch_nos ?? null) : null;
      const families = device.address_families;
      const familyEntries = !icmpOn
        ? []
        : families === undefined
          ? ICMP_FAMILIES
          : ICMP_FAMILIES.filter((fam) => families.includes(fam.family));
      return {
        ...device,
        // Native ping needs a concrete address, so drop any family the zone controller didn't resolve an IP for.
        icmp_families: familyEntries
          .map((fam) => ({ ...fam, ip: device.icmp_addresses?.[fam.family] }))
          .filter((fam): fam is { family: IcmpAddressFamily; suffix: string; ip: string } => isIpLiteral(fam.ip ?? '')),
        server_groups: baseServerGroups,
        snmp_agent: snmpAgent,
        snmp:
          !snmpOn || snmpAgent === null || !snmpTierAllows(device)
            ? null
            : v3 === null
              ? community === null
                ? null
                : { version: 2, community }
              : snmpReady.has(device.device_id)
                ? {
                    version: 3,
                    sec_name: escapeTelegrafDollar(v3.user),
                    sec_level: v3.priv_protocol === null ? 'authNoPriv' : 'authPriv',
                    auth_protocol: v3.auth_protocol,
                    auth_password: `@{${SNMP_SECRET_STORE_ID}:${snmpSecretKey(device.device_id, 'auth')}}`,
                    priv_protocol: v3.priv_protocol === null ? null : TELEGRAF_PRIV_PROTOCOLS[v3.priv_protocol],
                    priv_password: `@{${SNMP_SECRET_STORE_ID}:${snmpSecretKey(device.device_id, 'priv')}}`,
                  }
                : null,
        switch:
          nos === null
            ? null
            : {
                nos,
                vendor: SWITCH_VENDOR_LABELS[nos],
                groups: SWITCH_SNMP_GROUPS.map((group) => ({
                  fields: [],
                  table: null,
                  ...group,
                  interval: switchIntervalOf(group.interval),
                })),
              },
      };
    });
  const renderedIds = new Set(sorted.map((device) => device.device_id));
  for (const id of [...warnedBadSnmpAddress]) {
    if (!renderedIds.has(id)) warnedBadSnmpAddress.delete(id);
  }
  const usesSecretStore = sorted.some((device) => device.snmp?.version === 3);
  const pduProfiles = {
    get: (key: string | null | undefined): unknown => pduProfileByKey(key),
  };

  const { env, template } = getRenderer();
  const rendered = env.renderString(template, {
    devices: sorted,
    config: renderConfig,
    snmp_secret_store: usesSecretStore
      ? {
          id: SNMP_SECRET_STORE_ID,
          url: `${renderConfig.sensors_base_url}/api/telegraf/secrets`,
          token_header: BRIDGE_CREDENTIALS_TOKEN_HEADER,
          revision: config.snmp_secrets_revision ?? '',
        }
      : null,
    intervals: { icmp: intervalOf('icmp'), pdu_snmp: intervalOf('pdu_snmp') },
    has_switch_snmp: sorted.some((device) => device.switch !== null),
    cdu_tiers: CDU_TIERS.map((tier) => ({ ...tier, interval: intervalOf(tier.interval) })),
    pdu_profiles: pduProfiles,
    row_label_processors: rowLabelProcessors(sorted),
    unit_row_processors: unitRowProcessors(sorted),
    // A list, not the map: `{}` is truthy in JS, so an object gives the template no
    // usable emptiness check and the starlark block would render with no entries.
    static_labels: Object.entries(staticLabelMap(sorted)).map(([name, labels]) => ({
      name,
      pairs: Object.entries(labels).map(([label, value]) => ({ label, value })),
    })),
    static_label_measurements: staticLabelMeasurements(sorted),
    switch_group_names: SWITCH_SNMP_GROUPS.map((group) => group.name),
    allowed_series: allowedSeriesNames(sorted),
    row_dimensions: [...new Set(Object.values(DIMENSION_BY_TABLE))].sort(),
  });

  if (!config.addendum) return rendered;
  return `${rendered.trimEnd()}\n\n# ─── zone addendum (operator-supplied, validated by telegraf-manager) ───\n${config.addendum.trimEnd()}\n`;
}

// telegraf expands ${VAR} in the whole file before it parses it, and reads `$$` as a literal `$`
export function escapeTelegrafDollar(value: string): string {
  return value.split('$').join('$$');
}

// TOML basic strings share JSON's escape set; reuse jsonstr's body without its wrapping quotes so
// the template's own `"..."` delimiters stay in place. Guards device_id/hostname holding `"` or `\`.
export function tomlstr(value: string): string {
  return jsonstr(value).slice(1, -1);
}

export function jsonstr(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\b') out += '\\b';
    else if (ch === '\f') out += '\\f';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (code < 0x20) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out + '"';
}
