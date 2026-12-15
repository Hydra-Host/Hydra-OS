// Catalog multi-valued labels resolved to their one true value; without this these metrics ship with
// no `source`. All `source: redfish` — owned-device collection only takes the generic Redfish path.
export const RESOLVED_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  drive_health_info: { source: 'redfish' },
  gpu_temperature_celsius: { source: 'redfish' },
  psu_capacity_watts: { source: 'redfish' },
  psu_health_status_info: { source: 'redfish' },
  psu_input_voltage_volts: { source: 'redfish' },
  psu_model_info: { source: 'redfish' },
  psu_output_watts: { source: 'redfish' },
  psu_total_power_capacity_watts: { source: 'redfish' },
  psu_total_power_consumed_watts: { source: 'redfish' },
};

// Catalog calls these `redfish-hpe` (only HPE's template declared them), but we read all four off the
// standard Drive resource on every vendor. Genuinely HPE-path entries need HPE-host gating.
export const CORRECTED_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  // Not in the generated catalog: board temperature off the generic Redfish Thermal array
  // (Gigabyte MB_TEMP_L/R). The per-sensor name rides the `sensor` tag.
  bmc_board_temperature_celsius: { component: 'bmc', metric_type: 'temperature', zone: 'board' },
  // HGX GPU thermal margin: TLimit slack (°C below the throttle limit). `gpu` ordinal rides its tag.
  gpu_temperature_margin_celsius: { component: 'gpu', metric_type: 'temperature', source: 'redfish' },
  // HGX NVSwitch fabric-chip temperature. `nvswitch` ordinal rides its tag.
  nvswitch_temperature_celsius: { component: 'nvswitch', metric_type: 'temperature', source: 'redfish' },
  drive_media_type_info: { source: 'redfish' },
  drive_model_info: { source: 'redfish' },
  drive_serial_info: { source: 'redfish' },
  drive_size_bytes: { source: 'redfish' },
  // Not in the generated catalog: per-breaker power, which BayTech is the first profile to read.
  pdu_branch_power_factor_percent: { component: 'pdu', metric_type: 'power_factor' },
  pdu_branch_power_va: { component: 'pdu', metric_type: 'power', power_type: 'apparent' },
  pdu_branch_power_watts: { component: 'pdu', metric_type: 'power', power_type: 'real' },
  pdu_branch_current_max_amps: { component: 'pdu', metric_type: 'current_max' },
  pdu_branch_status: { component: 'pdu', metric_type: 'status' },
  pdu_phase_current_max_amps: { component: 'pdu', metric_type: 'current_max' },
};
