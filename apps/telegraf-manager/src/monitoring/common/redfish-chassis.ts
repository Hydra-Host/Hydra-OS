// redfish reads for metrics ipmi also supplies (power state, intrusion, dell/lenovo Sensors, fru) under ipmi's
// measurement names (ipmi-sensors.ts); the collect merge drops ipmi's copy, so sensor labels are redfish's.

import { applyValueMap } from '@repo/monitoring-common';
import { isRecord } from '@repo/utils';

import type { VendorHints } from './device-vendor-hints';
import { REDFISH_HEALTH_MAP, pushPoint, type MeasurementPoints } from './scrape-plan.service';

export interface RedfishTask {
  readonly url: string;
  readonly measurements: readonly string[];
  readonly parse: (body: Record<string, unknown>) => MeasurementPoints;
}

// vendors whose Sensors collection carries amps, airflow, utilization or statuses; elsewhere it is absent or
// empty, and `sensor list` supplies those readings
const SENSORS_COLLECTION_VENDORS: ReadonlySet<string> = new Set(['dell', 'lenovo']);

// ipmi `chassis status` reports intrusion as active/inactive; redfish names the cause
const INTRUSION_VALUES: Readonly<Record<string, number>> = { normal: 0, hardwareintrusion: 1, tamperingdetected: 1 };

// cubic-feet-per-minute spellings: idrac9 'CFM', xcc 'ft3/min', idrac10 the UCUM code '[ft_i]3/min'
const AIRFLOW_CFM_UNITS: ReadonlySet<string> = new Set(['cfm', 'ft3/min', '[ft_i]3/min']);

// the main fru `fru print` reports first; redfish identity lands on it so the series keep their labels
const BUILTIN_FRU = { device: 'Builtin FRU Device', fru_id: '0' } as const;

const SYSTEM_FRU_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ['Manufacturer', 'Product Manufacturer'],
  ['Model', 'Product Name'],
  ['PartNumber', 'Product Part Number'],
  ['SerialNumber', 'Product Serial'],
  ['AssetTag', 'Product Asset Tag'],
];

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function powerStatePoints(body: Record<string, unknown>): MeasurementPoints {
  const state = text(body['PowerState']);
  if (state === null) return {};
  return {
    bmc_chassis_power_status: [{ component: 'bmc', metric_type: 'power', value: state.toLowerCase(), info: 1 }],
  };
}

function intrusionPoints(body: Record<string, unknown>): MeasurementPoints {
  const security = body['PhysicalSecurity'];
  const sensor = isRecord(security) ? text(security['IntrusionSensor']) : null;
  const value = sensor === null ? undefined : INTRUSION_VALUES[sensor.toLowerCase()];
  return value === undefined ? {} : { chassis_intrusion: [{ value }] };
}

function sensorsByTypePoints(body: Record<string, unknown>): MeasurementPoints {
  const points: MeasurementPoints = {};
  const members = Array.isArray(body['Members']) ? body['Members'] : [];
  for (const member of members) {
    if (!isRecord(member)) continue;
    const sensor = text(member['Name']);
    if (sensor === null) continue;
    const type = member['ReadingType'];
    const reading = member['Reading'];
    // units gate the type: xcc labels its watts sensors Current and its fan rpm AirFlow
    const units = text(member['ReadingUnits'])?.toLowerCase();
    if (typeof reading === 'number') {
      if (type === 'Current' && units === 'a')
        pushPoint(points, 'bmc_current_amps', { component: 'bmc', metric_type: 'current', sensor, value: reading });
      if (type === 'AirFlow' && units !== undefined && AIRFLOW_CFM_UNITS.has(units))
        pushPoint(points, 'bmc_airflow_cfm', { component: 'bmc', metric_type: 'airflow', sensor, value: reading });
      if (type === 'Percent' && units === '%') {
        const value = Math.min(Math.max(reading, 0), 100);
        pushPoint(points, 'bmc_utilization_percent', { component: 'bmc', metric_type: 'utilization', sensor, value });
      }
    }
    const status = member['Status'];
    const value = isRecord(status) ? applyValueMap(status['Health'], REDFISH_HEALTH_MAP) : null;
    if (value === null) continue;
    if (type === 'Temperature') {
      pushPoint(points, 'bmc_temperature_status', {
        component: 'bmc',
        metric_type: 'temperature_status',
        sensor,
        value,
      });
    } else {
      pushPoint(points, 'bmc_sensor_status', { component: 'bmc', metric_type: 'status', sensor, value });
    }
  }
  return points;
}

function fruField(points: MeasurementPoints, field: string, value: string): void {
  pushPoint(points, 'bmc_fru', { component: 'bmc', metric_type: 'fru', ...BUILTIN_FRU, field, value, info: 1 });
}

function systemFruPoints(body: Record<string, unknown>): MeasurementPoints {
  const points: MeasurementPoints = {};
  for (const [key, field] of SYSTEM_FRU_FIELDS) {
    const value = text(body[key]);
    if (value !== null) fruField(points, field, value);
  }
  return points;
}

function chassisFruPoints(body: Record<string, unknown>): MeasurementPoints {
  const points: MeasurementPoints = {};
  const serial = text(body['SerialNumber']);
  if (serial !== null) fruField(points, 'Chassis Serial', serial);
  return points;
}

function chassisPath(hints: VendorHints): string {
  return `/redfish/v1/Chassis/${hints.baselineChassisId}${hints.baselineUrlTrailingSlash ? '/' : ''}`;
}

export function chassisStatusTasks(hints: VendorHints): RedfishTask[] {
  const tasks: RedfishTask[] = [
    { url: hints.systemPath, measurements: ['bmc_chassis_power_status'], parse: powerStatePoints },
    { url: chassisPath(hints), measurements: ['chassis_intrusion'], parse: intrusionPoints },
  ];
  if (SENSORS_COLLECTION_VENDORS.has(hints.vendor)) {
    tasks.push({
      url: `/redfish/v1/Chassis/${hints.baselineChassisId}/Sensors?$expand=.($levels=1)`,
      measurements: [
        'bmc_current_amps',
        'bmc_airflow_cfm',
        'bmc_utilization_percent',
        'bmc_temperature_status',
        'bmc_sensor_status',
      ],
      parse: sensorsByTypePoints,
    });
  }
  return tasks;
}

export function inventoryTasks(hints: VendorHints): RedfishTask[] {
  return [
    { url: hints.systemPath, measurements: ['bmc_fru'], parse: systemFruPoints },
    { url: chassisPath(hints), measurements: ['bmc_fru'], parse: chassisFruPoints },
  ];
}
