// IPMI-only bmc_* families, ported from the exporter's bmc_ipmi_sensors.yaml. Item names are
// synthesized as "<sensor>, <unit>" and "<sensor> Status" from `ipmitool sensor list`.

import { parseChassisStatus } from '@repo/monitoring-common';

import { ALL_MEASUREMENTS, pushPoint, type MeasurementPoints, type SensorPoint } from './scrape-plan.service';

type Labels = Readonly<Record<string, string>>;

interface Rule {
  readonly pattern: RegExp;
  readonly measurement: string;
  readonly labels: Labels;
  readonly sensor?: RegExp;
}

const TEMPERATURE: Labels = { component: 'bmc', metric_type: 'temperature' };
const STATUS: Labels = { component: 'bmc', metric_type: 'status' };

const READING_RULES: readonly Rule[] = [
  {
    pattern: /^(Inlet|Ambient|BP.Front).*, degrees C$/i,
    measurement: 'bmc_inlet_temperature_celsius',
    labels: { ...TEMPERATURE, zone: 'inlet' },
  },
  {
    pattern: /(exhaust|outlet.temp|outlet temp|temp.outlet).*, degrees C$/i,
    measurement: 'bmc_exhaust_temperature_celsius',
    labels: { ...TEMPERATURE, zone: 'exhaust' },
  },
  {
    pattern: /(system.temp|system temp|sys.temp|sys temp|mb.temp|temp.sys).*, degrees C$/i,
    measurement: 'bmc_system_temperature_celsius',
    labels: { ...TEMPERATURE, zone: 'system' },
  },
  {
    pattern: /^(GPU\d+ Temp|GPU\d+_PROC|GPU\d+_Temp|TEMP GPU\d+|Temp_GPU), degrees C$/i,
    measurement: 'gpu_temperature_celsius',
    labels: {},
  },
  {
    pattern: /gpu.*, degrees C$/i,
    measurement: 'bmc_gpu_temperature_celsius',
    labels: { ...TEMPERATURE, zone: 'gpu' },
  },
  { pattern: /, degrees C$/i, measurement: 'bmc_temperature_celsius', labels: TEMPERATURE },
  { pattern: /, RPM$/i, measurement: 'bmc_fan_speed_rpm', labels: { component: 'bmc', metric_type: 'fan' } },
  { pattern: /, Volts$/i, measurement: 'bmc_voltage_volts', labels: {} },
  { pattern: /, Watts$/i, measurement: 'bmc_power_watts', labels: { component: 'bmc', metric_type: 'power' } },
  { pattern: /, Amps$/i, measurement: 'bmc_current_amps', labels: { component: 'bmc', metric_type: 'current' } },
  {
    pattern: /, percent$/i,
    measurement: 'bmc_utilization_percent',
    labels: { component: 'bmc', metric_type: 'utilization' },
  },
  {
    pattern: /, megabyte$/i,
    measurement: 'bmc_capacity_megabytes',
    labels: { component: 'bmc', metric_type: 'capacity' },
  },
  { pattern: /, CFM$/i, measurement: 'bmc_airflow_cfm', labels: { component: 'bmc', metric_type: 'airflow' } },
  { pattern: /, unspecified$/i, measurement: 'bmc_sensor_value', labels: { component: 'bmc', metric_type: 'sensor' } },
];

const STATUS_RULES: readonly Rule[] = [
  {
    pattern: / Temp Status$/i,
    measurement: 'bmc_temperature_status',
    labels: { component: 'bmc', metric_type: 'temperature_status' },
    sensor: /^(.+) Temp Status$/i,
  },
  { pattern: /(fan|rpm) .* Status$|fan\d* status$/i, measurement: 'bmc_sensor_status', labels: STATUS },
  { pattern: /(\dv|vcc|vsb|vrm|psu|pwr|cur|volt) .* Status$/i, measurement: 'bmc_sensor_status', labels: STATUS },
  { pattern: /[_\d].* Status$/i, measurement: 'bmc_sensor_status', labels: STATUS },
  {
    pattern: /^(BMC|MB |PCH|CPU|GPU|SOC|MEM|IO |HGX|PSU|PWR|VCC|VMEM).* Status$/i,
    measurement: 'bmc_sensor_status',
    labels: STATUS,
  },
  {
    pattern: /^(TEMP|Sys|POWER|No Reading|Presence|Absent|State|CMOS|Chassis|ns |Drive).* Status$/i,
    measurement: 'bmc_sensor_status',
    labels: STATUS,
  },
];

// readings the redfish plan also ships stay redfish-only (hydra-d5zz) while redfish supplies them; a first
// match here drops the reading rather than letting it fall through to a later rule, exactly as the exporter's
// first-match would. The caller names the ones redfish does not supply for this device, and ipmi keeps those.
export const REDFISH_OWNED: ReadonlySet<string> = new Set(
  ALL_MEASUREMENTS.filter((m) => [...READING_RULES, ...STATUS_RULES].some((rule) => rule.measurement === m)),
);

// the template's ok/normal=1, warning=0.5, critical=0 scale over ipmitool's threshold codes.
const STATUS_VALUES: Readonly<Record<string, number>> = { ok: 1, nc: 0.5, cr: 0, nr: 0 };

// the exporter clamps any reading whose item name mentions one of these to 0..100.
const PERCENT_TERMS = ['utilization', 'usage', 'percent', '%', 'loss'];

// FRU fields emitted as metrics; checksums, chassis type and extras are never shipped.
const FRU_FIELDS = new Set([
  'Board Mfg Date',
  'Board Mfg',
  'Board Part Number',
  'Board Product',
  'Board Serial',
  'Chassis Serial',
  'Part Number',
  'Product Asset Tag',
  'Product Manufacturer',
  'Product Name',
  'Product Part Number',
  'Product Serial',
]);

export const SENSOR_LIST_COMMAND = ['sensor', 'list'];
export const FRU_PRINT_COMMAND = ['fru', 'print'];

export interface IpmiMeasurement {
  readonly name: string;
  readonly tags: readonly string[];
  readonly field: 'value' | 'info';
}

// the tags telegraf lifts off a point are the labels its rule emits, plus the sensor name
const tagsOf = (rule: Rule): string[] => [...Object.keys(rule.labels), 'sensor'];

/** `chassis_status` tier: one `sensor list` plus the extras read off the existing `chassis status` call. */
export const IPMI_CHASSIS_MEASUREMENTS: readonly IpmiMeasurement[] = [
  ...[...READING_RULES, ...STATUS_RULES]
    .filter(
      (rule, i, all) =>
        !REDFISH_OWNED.has(rule.measurement) && all.findIndex((r) => r.measurement === rule.measurement) === i,
    )
    .map((rule) => ({
      name: rule.measurement,
      tags: tagsOf(rule),
      field: 'value' as const,
    })),
  { name: 'bmc_chassis_power_status', tags: ['component', 'metric_type', 'value'], field: 'info' },
  { name: 'bmc_collector_status', tags: ['component', 'metric_type', 'collector'], field: 'value' },
];

/** Parsed out of the `chassis_status` tier too, for a device whose redfish does not supply them. */
export const IPMI_GAP_FILL_MEASUREMENTS: readonly IpmiMeasurement[] = READING_RULES.filter(
  (rule, i, all) =>
    REDFISH_OWNED.has(rule.measurement) && all.findIndex((r) => r.measurement === rule.measurement) === i,
).map((rule) => ({ name: rule.measurement, tags: tagsOf(rule), field: 'value' as const }));

/** `inventory` tier: `fru print`, near-static and slow on some BMCs; the collect merge keeps only the FRU fields redfish lacks. */
export const IPMI_INVENTORY_MEASUREMENTS: readonly IpmiMeasurement[] = [
  { name: 'bmc_fru', tags: ['component', 'metric_type', 'device', 'fru_id', 'field', 'value'], field: 'info' },
  { name: 'bmc_collector_status', tags: ['component', 'metric_type', 'collector'], field: 'value' },
];

function collectorPoint(collector: string | null): SensorPoint {
  return {
    component: 'bmc',
    metric_type: 'collector',
    ...(collector === null ? {} : { collector }),
    value: 1,
  };
}

function classify(rules: readonly Rule[], item: string): Rule | null {
  return rules.find((rule) => rule.pattern.test(item)) ?? null;
}

// `sensor list` as the zone controller runs it, with `-c`: name, then 9 fields (value, unit, status, 6
// thresholds); numeric rows only, discrete/unread sensors produce no items.
// Dell repeats names per socket ("Temp", "VCCD VR"); repeats are suffixed " #2", " #3" so each socket keeps its own series.
export function ipmiSensorPoints(stdout: string, fill: ReadonlySet<string> = new Set()): MeasurementPoints {
  const points: MeasurementPoints = {};
  const occurrences = new Map<string, number>();
  for (const line of stdout.split('\n')) {
    const fields = line.split(',');
    if (fields.length < 10) continue;
    const [rawValue, rawUnit, rawStatus] = fields.slice(-9).map((f) => f.trim());
    const firstName = fields.slice(0, -9).join(',').trim();
    if (!firstName || rawValue === undefined || !rawUnit || rawUnit === 'discrete') continue;
    let value = Number(rawValue);
    if (rawValue === '' || !Number.isFinite(value)) continue;
    const nth = (occurrences.get(firstName) ?? 0) + 1;
    occurrences.set(firstName, nth);
    const rawName = nth === 1 ? firstName : `${firstName} #${nth}`;

    const reading = classify(READING_RULES, `${rawName}, ${rawUnit}`);
    if (reading !== null && (fill.has(reading.measurement) || !REDFISH_OWNED.has(reading.measurement))) {
      if (PERCENT_TERMS.some((term) => `${rawName}, ${rawUnit}`.toLowerCase().includes(term))) {
        value = Math.min(Math.max(value > 1000 ? value / 10000 : value, 0), 100);
      }
      pushPoint(points, reading.measurement, { ...reading.labels, sensor: rawName, value });
    }

    const statusValue = rawStatus === undefined ? undefined : STATUS_VALUES[rawStatus.toLowerCase()];
    const status = classify(STATUS_RULES, `${rawName} Status`);
    if (status === null || statusValue === undefined) continue;
    const sensor = status.sensor?.exec(`${rawName} Status`)?.[1] ?? rawName;
    pushPoint(points, status.measurement, { ...status.labels, sensor, value: statusValue });
  }
  if (Object.keys(points).length > 0) pushPoint(points, 'bmc_collector_status', collectorPoint(null));
  return points;
}

/** Extras from the `chassis status` stdout already fetched for the fault flags. */
export function chassisExtraPoints(stdout: string): MeasurementPoints {
  const fields = parseChassisStatus(stdout);
  if (Object.keys(fields).length === 0) return {};
  const points: MeasurementPoints = {};
  const power = fields['System Power'];
  if (power !== undefined) {
    pushPoint(points, 'bmc_chassis_power_status', {
      component: 'bmc',
      metric_type: 'power',
      value: power,
      info: power !== '' ? 1 : 0,
    });
  }
  pushPoint(points, 'bmc_collector_status', collectorPoint('Chassis Status'));
  return points;
}

const FRU_DEVICE = /^FRU Device Description\s*:\s*(.+) \(ID (\d+)\)\s*$/;
const FRU_FIELD = /^\s+(.+?)\s*:\s*(.*?)\s*$/;

export function fruPoints(stdout: string): MeasurementPoints {
  const points: MeasurementPoints = {};
  let device: { name: string; id: string } | null = null;
  for (const line of stdout.split('\n')) {
    const header = FRU_DEVICE.exec(line);
    if (header !== null) {
      device = { name: header[1] ?? '', id: header[2] ?? '' };
      continue;
    }
    const field = FRU_FIELD.exec(line);
    if (device === null || field === null) continue;
    const [, name = '', value = ''] = field;
    if (!FRU_FIELDS.has(name)) continue;
    pushPoint(points, 'bmc_fru', {
      component: 'bmc',
      metric_type: 'fru',
      device: device.name,
      fru_id: device.id,
      field: name,
      value,
      info: value !== '' ? 1 : 0,
    });
  }
  if (Object.keys(points).length > 0) pushPoint(points, 'bmc_collector_status', collectorPoint('FRU Info'));
  return points;
}
