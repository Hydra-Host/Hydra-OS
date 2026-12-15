import type { SwitchNos } from '@repo/monitoring-common';

import type { SnmpField, SnmpTableField } from './pdu-snmp-profiles';

// the exporter's `vendor` label on switch series
export const SWITCH_VENDOR_LABELS: Readonly<Record<SwitchNos, string>> = {
  cumulus: 'Cumulus',
  nvos: 'NVOS',
  sonic: 'SONiC',
};

export type SwitchIntervalGroup = 'chassis_status' | 'sensors' | 'health' | 'inventory';

// one telegraf input per group; `name` is the raw measurement the switch starlark turns into exporter series
export interface SwitchSnmpGroup {
  name: string;
  interval: SwitchIntervalGroup;
  fields?: SnmpField[];
  table?: SnmpTableField[];
}

// Cumulus/NVOS/SONiC share every OID; intervals (10m sysinfo/storage, 2m cpu, 5m
// interfaces/sensors) match the zone defaults
export const SWITCH_SNMP_GROUPS: readonly SwitchSnmpGroup[] = [
  {
    name: 'switch_system',
    interval: 'health',
    fields: [
      { name: 'uptime_network', oid: '1.3.6.1.2.1.1.3.0' },
      { name: 'uptime_hardware', oid: '1.3.6.1.2.1.25.1.1.0' },
    ],
  },
  {
    name: 'switch_cpu',
    interval: 'chassis_status',
    table: [{ name: 'load', oid: '1.3.6.1.2.1.25.3.3.1.2' }],
  },
  {
    name: 'switch_if',
    interval: 'sensors',
    table: [
      { name: 'ifname', oid: '1.3.6.1.2.1.31.1.1.1.1', is_tag: true },
      { name: 'type', oid: '1.3.6.1.2.1.2.2.1.3' },
      { name: 'admin_status', oid: '1.3.6.1.2.1.2.2.1.7' },
      { name: 'oper_status', oid: '1.3.6.1.2.1.2.2.1.8' },
      { name: 'in_discards', oid: '1.3.6.1.2.1.2.2.1.13' },
      { name: 'in_errors', oid: '1.3.6.1.2.1.2.2.1.14' },
      { name: 'out_discards', oid: '1.3.6.1.2.1.2.2.1.19' },
      { name: 'out_errors', oid: '1.3.6.1.2.1.2.2.1.20' },
      { name: 'hc_in_octets', oid: '1.3.6.1.2.1.31.1.1.1.6' },
      { name: 'hc_out_octets', oid: '1.3.6.1.2.1.31.1.1.1.10' },
      { name: 'high_speed', oid: '1.3.6.1.2.1.31.1.1.1.15' },
    ],
  },
  {
    // entPhysicalDescr shares entPhysicalIndex with ENTITY-SENSOR, so telegraf joins them into one row
    name: 'switch_sensor',
    interval: 'sensors',
    table: [
      { name: 'descr', oid: '1.3.6.1.2.1.47.1.1.1.1.2', is_tag: true },
      { name: 'value', oid: '1.3.6.1.2.1.99.1.1.1.4' },
      { name: 'precision', oid: '1.3.6.1.2.1.99.1.1.1.3' },
      { name: 'status', oid: '1.3.6.1.2.1.99.1.1.1.5' },
    ],
  },
  {
    name: 'switch_storage',
    interval: 'health',
    table: [
      { name: 'descr', oid: '1.3.6.1.2.1.25.2.3.1.3', is_tag: true },
      { name: 'type', oid: '1.3.6.1.2.1.25.2.3.1.2' },
      { name: 'units', oid: '1.3.6.1.2.1.25.2.3.1.4' },
      { name: 'size', oid: '1.3.6.1.2.1.25.2.3.1.5' },
      { name: 'used', oid: '1.3.6.1.2.1.25.2.3.1.6' },
    ],
  },
];

// what the switch starlark emits; drives the static-label processor's names and namepass
export const SWITCH_METRIC_NAMES: readonly string[] = [
  'switch_uptime_network_seconds',
  'switch_uptime_hardware_seconds',
  'switch_cpu_utilization_percent',
  'switch_interface_bits_in',
  'switch_interface_bits_out',
  'switch_interface_errors_in',
  'switch_interface_errors_out',
  'switch_interface_discards_in',
  'switch_interface_discards_out',
  'switch_interface_speed_bps',
  'switch_interface_oper_status',
  'switch_interface_admin_status',
  'switch_interface_type',
  'switch_temperature_celsius',
  'switch_fan_speed_rpm',
  'switch_fan_speed_percent',
  'switch_voltage_volts',
  'switch_power_watts',
  'switch_current_amperes',
  'switch_sensor_status',
  'switch_filesystem_total_bytes',
  'switch_filesystem_used_bytes',
  'switch_filesystem_utilization_percent',
  'switch_memory_total_bytes',
  'switch_memory_used_bytes',
  'switch_memory_utilization_percent',
];
