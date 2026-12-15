import { isRecord } from '@repo/utils';

export interface SnmpField {
  name: string;
  oid: string;
  conversion?: string | null;
}

export interface SnmpTableField {
  name: string;
  oid: string;
  is_tag?: boolean;
  conversion?: string | null;
  drop_when_negative?: boolean;
}

// Synthesises the exporter's row label ("Bank 3") from the SNMP row index for tables with no name
// column; `replacement` uses telegraf ${n} group refs. Without it the tag is the raw index.
export interface RowLabelFromIndex {
  pattern: string;
  replacement: string;
}

export interface SnmpTable {
  name: string;
  index_as_tag: boolean;
  fields: SnmpTableField[];
  /** Set only for tables with NO name column; drives a rendered processors.regex block. */
  row_label?: RowLabelFromIndex;
  unit_row?: string;
}

export interface PduSnmpProfile {
  // The `vendor` LABEL value (must match the exporter's), not the PDU_PROFILES key: key = OID set
  // ("vertiv-geist"), label = manufacturer ("vertiv").
  vendor: string;
  sysobjectid_prefix: string;
  fields: SnmpField[];
  tables: SnmpTable[];
}

// The per-row name column, tagged with the exporter's dimension for the table (not generic `name`)
// so a panel doing `by (outlet)` sees the series.
export function t(oid: string, dimension: string): SnmpTableField {
  return { name: dimension, oid, is_tag: true };
}

/** Scaling: float(1)=÷10, float(2)=÷100. Scalars hang off device index .1. */
const VERTIV_GEIST: PduSnmpProfile = {
  vendor: 'vertiv',
  sysobjectid_prefix: '1.3.6.1.4.1.21239.5',
  fields: [
    { name: 'uptime_seconds', oid: '1.3.6.1.2.1.1.3.0', conversion: 'float(2)' },
    { name: 'alarm_count', oid: '1.3.6.1.4.1.21239.5.2.1.13.0' },
    { name: 'warning_count', oid: '1.3.6.1.4.1.21239.5.2.1.14.0' },
    { name: 'availability', oid: '1.3.6.1.4.1.21239.5.2.3.1.1.5.1' },
    { name: 'total_power_watts', oid: '1.3.6.1.4.1.21239.5.2.3.1.1.9.1' },
    { name: 'total_power_va', oid: '1.3.6.1.4.1.21239.5.2.3.1.1.10.1' },
    { name: 'total_power_factor_percent', oid: '1.3.6.1.4.1.21239.5.2.3.1.1.11.1' },
    { name: 'total_energy_wh', oid: '1.3.6.1.4.1.21239.5.2.3.1.1.12.1' },
  ],
  tables: [
    {
      name: 'pdu_phase',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.21239.5.2.3.2.1.2', 'phase'),
        { name: 'voltage_volts', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.4', conversion: 'float(1)' },
        { name: 'current_amps', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.8', conversion: 'float(2)' },
        { name: 'power_watts', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.12' },
        { name: 'power_va', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.13' },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.14' },
        { name: 'energy_wh', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.15' },
        { name: 'balance_percent', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.17' },
        { name: 'crest_factor', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.19', conversion: 'float(2)' },
        { name: 'load_percent', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.28', conversion: 'float(2)' },
        { name: 'frequency_hz', oid: '1.3.6.1.4.1.21239.5.2.3.2.1.29', conversion: 'float(2)' },
      ],
    },
    {
      name: 'pdu_branch',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.21239.5.2.3.3.1.2', 'branch'),
        { name: 'current_amps', oid: '1.3.6.1.4.1.21239.5.2.3.3.1.4', conversion: 'float(2)' },
        { name: 'loss_of_load', oid: '1.3.6.1.4.1.21239.5.2.3.3.1.21' },
        { name: 'load_percent', oid: '1.3.6.1.4.1.21239.5.2.3.3.1.28', conversion: 'float(2)' },
      ],
    },
    {
      name: 'pdu_line',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.21239.5.2.3.4.1.2', 'line'),
        { name: 'current_amps', oid: '1.3.6.1.4.1.21239.5.2.3.4.1.4', conversion: 'float(2)' },
      ],
    },
    {
      name: 'pdu_outlet',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.21239.5.2.3.6.1.2', 'outlet'),
        { name: 'voltage_volts', oid: '1.3.6.1.4.1.21239.5.2.3.6.1.4', conversion: 'float(1)' },
        { name: 'current_amps', oid: '1.3.6.1.4.1.21239.5.2.3.6.1.8', conversion: 'float(2)' },
        { name: 'power_watts', oid: '1.3.6.1.4.1.21239.5.2.3.6.1.12' },
        { name: 'power_va', oid: '1.3.6.1.4.1.21239.5.2.3.6.1.13' },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.21239.5.2.3.6.1.14' },
        { name: 'energy_wh', oid: '1.3.6.1.4.1.21239.5.2.3.6.1.15' },
        { name: 'load_percent', oid: '1.3.6.1.4.1.21239.5.2.3.6.1.28', conversion: 'float(2)' },
      ],
    },
    {
      name: 'pdu_outlet_switch',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.21239.5.2.3.5.1.2', 'outlet'),
        { name: 'state', oid: '1.3.6.1.4.1.21239.5.2.3.5.1.4' },
        { name: 'relay_failure', oid: '1.3.6.1.4.1.21239.5.2.3.5.1.5' },
      ],
    },
    {
      name: 'pdu_temp',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.21239.5.2.4.1.2', 'sensor'),
        { name: 'temperature_celsius', oid: '1.3.6.1.4.1.21239.5.2.4.1.5', conversion: 'float(1)' },
      ],
    },
    {
      name: 'pdu_thd',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.21239.5.2.9.1.2', 'sensor'),
        { name: 'temperature_celsius', oid: '1.3.6.1.4.1.21239.5.2.9.1.5', conversion: 'float(1)' },
        { name: 'humidity_percent', oid: '1.3.6.1.4.1.21239.5.2.9.1.6' },
        { name: 'dew_point_celsius', oid: '1.3.6.1.4.1.21239.5.2.9.1.7', conversion: 'float(1)' },
      ],
    },
  ],
};

// Mixes the legacy rPDU MIB (.318.1.1.12) and rPDU2 (.318.1.1.26). Inlet/phase real and apparent
// power are reported in TENS of watts/VA, hence float(-1) (= ×10).
const APC: PduSnmpProfile = {
  vendor: 'apc',
  sysobjectid_prefix: '1.3.6.1.4.1.318',
  fields: [
    { name: 'uptime_seconds', oid: '1.3.6.1.2.1.1.3.0', conversion: 'float(2)' },
    { name: 'total_power_watts', oid: '1.3.6.1.4.1.318.1.1.12.1.16.0' },
  ],
  tables: [
    {
      name: 'pdu_inlet',
      index_as_tag: true,
      fields: [
        { name: 'status', oid: '1.3.6.1.4.1.318.1.1.26.4.3.1.4' },
        { name: 'power_watts', oid: '1.3.6.1.4.1.318.1.1.26.4.3.1.5', conversion: 'float(-1)' },
        { name: 'power_va', oid: '1.3.6.1.4.1.318.1.1.26.4.3.1.6', conversion: 'float(-1)' },
        { name: 'energy_wh', oid: '1.3.6.1.4.1.318.1.1.26.4.3.1.9' },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.318.1.1.26.4.3.1.17' },
      ],
      row_label: { pattern: '^(\\d+)$', replacement: 'Inlet ${1}' },
    },
    {
      name: 'pdu_phase',
      index_as_tag: true,
      fields: [
        { name: 'module', oid: '1.3.6.1.4.1.318.1.1.26.6.3.1.2', is_tag: true },
        { name: 'number', oid: '1.3.6.1.4.1.318.1.1.26.6.3.1.3', is_tag: true },
        { name: 'status', oid: '1.3.6.1.4.1.318.1.1.26.6.3.1.4' },
        { name: 'current_amps', oid: '1.3.6.1.4.1.318.1.1.26.6.3.1.5', conversion: 'float(1)' },
        { name: 'voltage_volts', oid: '1.3.6.1.4.1.318.1.1.26.6.3.1.6', drop_when_negative: true },
        {
          name: 'power_watts',
          oid: '1.3.6.1.4.1.318.1.1.26.6.3.1.7',
          conversion: 'float(-1)',
          drop_when_negative: true,
        },
        { name: 'power_va', oid: '1.3.6.1.4.1.318.1.1.26.6.3.1.8', conversion: 'float(-1)', drop_when_negative: true },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.318.1.1.26.6.3.1.9', drop_when_negative: true },
        { name: 'current_max_amps', oid: '1.3.6.1.4.1.318.1.1.26.6.3.1.10', conversion: 'float(1)' },
      ],
      unit_row: 'Phase',
    },
    {
      name: 'pdu_branch',
      index_as_tag: true,
      fields: [
        { name: 'module', oid: '1.3.6.1.4.1.318.1.1.26.8.3.1.2', is_tag: true },
        { name: 'number', oid: '1.3.6.1.4.1.318.1.1.26.8.3.1.3', is_tag: true },
        { name: 'status', oid: '1.3.6.1.4.1.318.1.1.26.8.3.1.4' },
        { name: 'current_amps', oid: '1.3.6.1.4.1.318.1.1.26.8.3.1.5', conversion: 'float(1)' },
        { name: 'current_max_amps', oid: '1.3.6.1.4.1.318.1.1.26.8.3.1.6', conversion: 'float(1)' },
      ],
      unit_row: 'Bank',
    },
    {
      name: 'pdu_sensor',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.318.1.1.26.10.2.2.1.3', 'sensor'),
        { name: 'temperature_celsius', oid: '1.3.6.1.4.1.318.1.1.26.10.2.2.1.5', conversion: 'float(1)' },
        { name: 'humidity_percent', oid: '1.3.6.1.4.1.318.1.1.26.10.2.2.1.6' },
      ],
    },
  ],
};

/** Composite row indices (unit.breaker / unit.outlet) surface as the `index` tag. */
const ENCONNEX: PduSnmpProfile = {
  vendor: 'enconnex',
  sysobjectid_prefix: '1.3.6.1.4.1.52251.10.1',
  fields: [],
  tables: [
    {
      name: 'pdu_inlet',
      index_as_tag: true,
      fields: [
        { name: 'power_watts', oid: '1.3.6.1.4.1.52251.10.1.2.1.1.4' },
        { name: 'power_va', oid: '1.3.6.1.4.1.52251.10.1.2.1.1.5' },
        { name: 'energy_wh', oid: '1.3.6.1.4.1.52251.10.1.2.1.1.8' },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.52251.10.1.2.1.1.9' },
        { name: 'current_amps', oid: '1.3.6.1.4.1.52251.10.1.2.1.1.11', conversion: 'float(2)' },
      ],
      row_label: { pattern: '^(\\d+)$', replacement: 'Inlet ${1}' },
    },
    {
      name: 'pdu_phase',
      index_as_tag: true,
      fields: [
        { name: 'voltage_volts', oid: '1.3.6.1.4.1.52251.10.1.2.2.1.3', conversion: 'float(1)' },
        { name: 'current_amps', oid: '1.3.6.1.4.1.52251.10.1.2.2.1.11', conversion: 'float(2)' },
        { name: 'load_percent', oid: '1.3.6.1.4.1.52251.10.1.2.2.1.17' },
        { name: 'power_watts', oid: '1.3.6.1.4.1.52251.10.1.2.2.1.19' },
        { name: 'power_va', oid: '1.3.6.1.4.1.52251.10.1.2.2.1.20' },
        { name: 'energy_wh', oid: '1.3.6.1.4.1.52251.10.1.2.2.1.21' },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.52251.10.1.2.2.1.23' },
        { name: 'frequency_hz', oid: '1.3.6.1.4.1.52251.10.1.2.2.1.24', conversion: 'float(1)' },
        { name: 'temperature_celsius', oid: '1.3.6.1.4.1.52251.10.1.2.2.1.25' },
      ],
      row_label: { pattern: '^(\\d+)\\.(\\d+)$', replacement: 'Unit ${1} Breaker ${2}' },
    },
    {
      name: 'pdu_outlet',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.52251.10.1.5.1.1.2', 'outlet'),
        { name: 'current_amps', oid: '1.3.6.1.4.1.52251.10.1.5.1.1.5', conversion: 'float(2)' },
        { name: 'state', oid: '1.3.6.1.4.1.52251.10.1.5.1.1.6' },
        { name: 'power_va', oid: '1.3.6.1.4.1.52251.10.1.5.1.1.12' },
        { name: 'power_watts', oid: '1.3.6.1.4.1.52251.10.1.5.1.1.13' },
        { name: 'energy_wh', oid: '1.3.6.1.4.1.52251.10.1.5.1.1.14' },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.52251.10.1.5.1.1.16' },
        { name: 'temperature_celsius', oid: '1.3.6.1.4.1.52251.10.1.5.1.1.17' },
      ],
    },
  ],
};

// Eaton ePDU G4: current/voltage in MILLI-units (float(3)); row names from descriptor columns, not
// the index — branch 1..6 is "Branch A".."Branch F".
const EATON: PduSnmpProfile = {
  vendor: 'eaton',
  sysobjectid_prefix: '1.3.6.1.4.1.534.6.6.7',
  fields: [
    { name: 'uptime_seconds', oid: '1.3.6.1.2.1.1.3.0', conversion: 'float(2)' },
    { name: 'total_power_watts', oid: '1.3.6.1.4.1.534.6.6.7.3.5.1.4.0.1' },
    { name: 'total_power_va', oid: '1.3.6.1.4.1.534.6.6.7.3.5.1.3.0.1' },
    { name: 'total_energy_wh', oid: '1.3.6.1.4.1.534.6.6.7.3.5.1.5.0.1' },
  ],
  tables: [
    {
      name: 'pdu_phase',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.534.6.6.7.3.3.1.12.0.1', 'phase'),
        { name: 'voltage_volts', oid: '1.3.6.1.4.1.534.6.6.7.3.2.1.3.0.1', conversion: 'float(3)' },
        { name: 'current_amps', oid: '1.3.6.1.4.1.534.6.6.7.3.3.1.4.0.1', conversion: 'float(3)' },
        { name: 'power_va', oid: '1.3.6.1.4.1.534.6.6.7.3.4.1.3.0.1' },
        { name: 'power_watts', oid: '1.3.6.1.4.1.534.6.6.7.3.4.1.4.0.1' },
        { name: 'energy_wh', oid: '1.3.6.1.4.1.534.6.6.7.3.4.1.5.0.1' },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.534.6.6.7.3.4.1.8.0.1', conversion: 'float(2)' },
      ],
    },
    {
      name: 'pdu_branch',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.534.6.6.7.5.1.1.3.0', 'branch'),
        { name: 'current_amps', oid: '1.3.6.1.4.1.534.6.6.7.5.4.1.3.0', conversion: 'float(3)' },
        { name: 'rated_current_amps', oid: '1.3.6.1.4.1.534.6.6.7.5.4.1.2.0', conversion: 'float(3)' },
        { name: 'voltage_volts', oid: '1.3.6.1.4.1.534.6.6.7.5.3.1.3.0', conversion: 'float(3)' },
      ],
    },
    {
      name: 'pdu_outlet',
      index_as_tag: true,
      fields: [
        t('1.3.6.1.4.1.534.6.6.7.6.1.1.3.0', 'outlet'),
        { name: 'current_amps', oid: '1.3.6.1.4.1.534.6.6.7.6.4.1.3.0', conversion: 'float(3)' },
        { name: 'rated_current_amps', oid: '1.3.6.1.4.1.534.6.6.7.6.4.1.2.0', conversion: 'float(3)' },
        { name: 'power_watts', oid: '1.3.6.1.4.1.534.6.6.7.6.5.1.4.0' },
        { name: 'state', oid: '1.3.6.1.4.1.534.6.6.7.6.2.1.2.0' },
      ],
    },
  ],
};

// BayTech MMP: current, voltage and temperature in tenths (float(1)), energy in kWh (float(-3) = ×1000).
// The outlet name column is space-padded, so rows are labelled from the index.
const BAYTECH: PduSnmpProfile = {
  vendor: 'baytech',
  sysobjectid_prefix: '1.3.6.1.4.1.4779',
  fields: [
    { name: 'uptime_seconds', oid: '1.3.6.1.2.1.1.3.0', conversion: 'float(2)' },
    { name: 'total_power_watts', oid: '1.3.6.1.4.1.4779.1.3.5.2.1.7.1' },
    { name: 'total_energy_wh', oid: '1.3.6.1.4.1.4779.1.3.5.2.1.25.1', conversion: 'float(-3)' },
    { name: 'temperature_celsius', oid: '1.3.6.1.4.1.4779.1.3.5.2.1.8.1', conversion: 'float(1)' },
  ],
  tables: [
    {
      name: 'pdu_phase',
      index_as_tag: true,
      fields: [{ name: 'current_amps', oid: '1.3.6.1.4.1.4779.1.3.5.14.1.3', conversion: 'float(1)' }],
      row_label: { pattern: '^(\\d+)\\.(\\d+)$', replacement: 'Unit ${1} Phase ${2}' },
    },
    {
      name: 'pdu_branch',
      index_as_tag: true,
      fields: [
        { name: 'current_amps', oid: '1.3.6.1.4.1.4779.1.3.5.9.1.4', conversion: 'float(1)' },
        { name: 'voltage_volts', oid: '1.3.6.1.4.1.4779.1.3.5.9.1.6', conversion: 'float(1)' },
        { name: 'power_watts', oid: '1.3.6.1.4.1.4779.1.3.5.9.1.7' },
        { name: 'power_va', oid: '1.3.6.1.4.1.4779.1.3.5.9.1.8' },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.4779.1.3.5.9.1.10' },
      ],
      row_label: { pattern: '^(\\d+)\\.(\\d+)$', replacement: 'Unit ${1} Breaker ${2}' },
    },
    {
      name: 'pdu_outlet',
      index_as_tag: true,
      fields: [
        { name: 'state', oid: '1.3.6.1.4.1.4779.1.3.5.3.1.3' },
        { name: 'current_amps', oid: '1.3.6.1.4.1.4779.1.3.5.3.1.5', conversion: 'float(1)' },
        { name: 'voltage_volts', oid: '1.3.6.1.4.1.4779.1.3.5.3.1.7', conversion: 'float(1)' },
        { name: 'power_watts', oid: '1.3.6.1.4.1.4779.1.3.5.3.1.8' },
        { name: 'power_va', oid: '1.3.6.1.4.1.4779.1.3.5.3.1.9' },
        { name: 'power_factor_percent', oid: '1.3.6.1.4.1.4779.1.3.5.3.1.10' },
        { name: 'energy_wh', oid: '1.3.6.1.4.1.4779.1.3.5.3.1.14', conversion: 'float(-3)' },
      ],
      row_label: { pattern: '^(\\d+)\\.(\\d+)$', replacement: 'U${1}-Outlet ${2}' },
    },
  ],
};

// every series name a profile emits: `pdu_<field>` for scalars, `<table>_<field>` for table columns
export function pduProfileMetricNames(profile: PduSnmpProfile): string[] {
  return [
    ...profile.fields.map((field) => `pdu_${field.name}`),
    ...profile.tables.flatMap((table) =>
      table.fields.filter((tf) => tf.is_tag !== true).map((tf) => `${table.name}_${tf.name}`),
    ),
  ];
}

export const PDU_PROFILES: Readonly<Record<string, PduSnmpProfile>> = {
  'vertiv-geist': VERTIV_GEIST,
  apc: APC,
  enconnex: ENCONNEX,
  eaton: EATON,
  baytech: BAYTECH,
};

// Order matters only in that each needle set is disjoint; eaton (.534) must not fall through to
// enconnex (.52251), whose OIDs all return noSuchObject on an Eaton PDU.
const VENDOR_MATCHERS: ReadonlyArray<readonly [readonly string[], string]> = [
  [['vertiv', 'geist'], 'vertiv-geist'],
  [['apc', 'schneider'], 'apc'],
  [['enconnex'], 'enconnex'],
  [['eaton'], 'eaton'],
  [['baytech', 'bay technical'], 'baytech'],
];

export function deviceTypeStrings(deviceData: unknown): string[] {
  if (!isRecord(deviceData)) {
    return [];
  }
  const out: string[] = [];
  const dt = deviceData.device_type;
  if (isRecord(dt)) {
    for (const key of ['slug', 'model'] as const) {
      const val = dt[key];
      if (typeof val === 'string') {
        out.push(val.toLowerCase());
      }
    }
    const manufacturer = dt.manufacturer;
    if (isRecord(manufacturer)) {
      for (const key of ['slug', 'name'] as const) {
        const val = manufacturer[key];
        if (typeof val === 'string') {
          out.push(val.toLowerCase());
        }
      }
    }
  } else if (typeof dt === 'string') {
    out.push(dt.toLowerCase());
  }
  return out;
}

export function classifyPduVendor(deviceData: unknown): string | null {
  const haystack = deviceTypeStrings(deviceData).join(' ');
  if (!haystack) {
    return null;
  }
  for (const [fragments, key] of VENDOR_MATCHERS) {
    if (fragments.some((fragment) => haystack.includes(fragment))) {
      return key;
    }
  }
  return null;
}
