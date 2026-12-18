// The `scrape-plan-v1` corpus locks the byte-stable outputs of buildScrapePlan and extractPoints — both must remain pure.

import { applyValueMap, canonicalNumeric, coerceFloat, type ValueMap } from '@repo/monitoring-common';
import { isRecord } from '@repo/utils';

import { GpuLayout, defaultVendorHints, type VendorHints } from './device-vendor-hints';

export const ALL_MEASUREMENTS = [
  'bmc_inlet_temperature_celsius',
  'bmc_exhaust_temperature_celsius',
  'bmc_board_temperature_celsius',
  'cpu_temperature_celsius',
  'fan_speed_rpm',
  'sensor_fan_percent',
  'bmc_voltage_volts',
  'sensor_psu_watts',
  'bmc_chassis_power_watts',
  'gpu_temperature_celsius',
  'gpu_temperature_margin_celsius',
  'gpu_dram_temperature_celsius',
  'gpu_power_watts',
  'gpu_dram_power_watts',
  'gpu_voltage_volts',
  'gpu_energy_joules',
  'gpu_bandwidth_percent',
  'gpu_operating_speed_mhz',
  'gpu_core_voltage_volts',
  'gpu_sm_utilization_percent',
  'gpu_graphics_engine_activity_percent',
  'gpu_tensor_core_activity_percent',
  'gpu_fp16_activity_percent',
  'gpu_fp32_activity_percent',
  'gpu_fp64_activity_percent',
  'gpu_pcie_rx_bandwidth_gbps',
  'gpu_pcie_tx_bandwidth_gbps',
  'gpu_nvlink_rx_bandwidth_gbps',
  'gpu_nvlink_tx_bandwidth_gbps',
  'gpu_pcie_correctable_errors_total',
  'gpu_pcie_fatal_errors_total',
  'gpu_pcie_nonfatal_errors_total',
  'gpu_ecc_correctable_errors_total',
  'gpu_ecc_uncorrectable_errors_total',
  'gpu_state',
  'gpu_health_ok',
  'nvswitch_temperature_celsius',
  'cpu_state',
  'cpu_health_ok',
  'psu_capacity_watts',
  'psu_input_watts',
  'psu_output_watts',
  'psu_input_voltage_volts',
  'psu_health_ok',
  'psu_total_power_capacity_watts',
  'psu_total_power_consumed_watts',
  'drive_size_bytes',
  'drive_life_left_percent',
  'nic_speed_mbps',
  // IPMI chassis status fields, not Redfish probes — collected once per cycle from
  // `ipmitool chassis status` and merged into the same document (see chassis-status.ts).
  'cooling_fan_fault',
  'main_power_fault',
  'power_control_fault',
  'power_overload',
  'drive_fault',
  'chassis_intrusion',
  'power_interlock',
  'front_panel_lockout',
] as const;

export type Measurement = (typeof ALL_MEASUREMENTS)[number];

// String-valued measurements, rendered by their own json_v2 block. Named without the `_info` suffix
// and fielded `info` so the serializer rebuilds `<name>_info{value="<string>"} 1` with no processor.
export const INFO_MEASUREMENTS = [
  'gpu_model',
  'gpu_manufacturer',
  'gpu_serial',
  'gpu_device',
  'drive_model',
  'drive_serial',
  'drive_media_type',
  'drive_health',
  'drive_failure_predicted',
  'nic_health',
  'nic_link_status',
  'nic_mac_address',
  'psu_health_status',
  'psu_model',
  'cpu_model',
  'cpu_manufacturer',
] as const;

export const DEFAULT_VENDOR_HINTS: VendorHints = defaultVendorHints();

export interface Extract {
  measurement: string;
  valuePath: string;
  /** Emit as an info point: the reading becomes the `value` tag, `info` becomes 1/0. */
  asInfo?: boolean;
  /** Tag with the first integer in the name_key value: "PS1 Status" -> psu="1", matching the exporter's regex. */
  numberFromName?: boolean;
  // Ordered state-string -> number for non-numeric readings; case-insensitive substring, first entry
  // wins, so "inactive" must precede "active". An array, not an object: JS reorders integer keys.
  valueMap?: ValueMap | null;
  array: string | null;
  nameKey: string | null;
  nameTag: string;
  // Fans one Redfish array out to several measurements; group 1, if any, becomes the tag. Elements
  // matching no pattern are DROPPED — there is deliberately no generic-temperature fallback.
  nameMatch?: string | null;
  scale: number;
  okValue: string | null;
  rankNumericTag: boolean;
}

export const EXTRACT_DEFAULTS = {
  asInfo: false,
  numberFromName: false,
  valueMap: null,
  array: null,
  nameKey: null,
  nameTag: 'sensor',
  nameMatch: null,
  scale: 1.0,
  okValue: null,
  rankNumericTag: false,
} as const;

export function makeExtract(
  measurement: string,
  valuePath: string,
  overrides: Partial<Omit<Extract, 'measurement' | 'valuePath'>> = {},
): Extract {
  return {
    measurement,
    valuePath,
    asInfo: overrides.asInfo ?? EXTRACT_DEFAULTS.asInfo,
    numberFromName: overrides.numberFromName ?? EXTRACT_DEFAULTS.numberFromName,
    valueMap: overrides.valueMap ?? EXTRACT_DEFAULTS.valueMap,
    array: overrides.array ?? EXTRACT_DEFAULTS.array,
    nameKey: overrides.nameKey ?? EXTRACT_DEFAULTS.nameKey,
    nameTag: overrides.nameTag ?? EXTRACT_DEFAULTS.nameTag,
    nameMatch: overrides.nameMatch ?? EXTRACT_DEFAULTS.nameMatch,
    scale: overrides.scale ?? EXTRACT_DEFAULTS.scale,
    okValue: overrides.okValue ?? EXTRACT_DEFAULTS.okValue,
    rankNumericTag: overrides.rankNumericTag ?? EXTRACT_DEFAULTS.rankNumericTag,
  };
}

// Not a 0/1 pair: a degraded-but-serving part reads 0.5, so a dashboard thresholding on `< 1`
// catches it while `== 0` does not.
export const REDFISH_HEALTH_MAP: ValueMap = [
  ['ok', 1],
  ['warning', 0.5],
  ['critical', 0],
];

export const REDFISH_STATE_MAP: ValueMap = [
  ['enabled', 1],
  ['standbyoffline', 0.5],
  ['disabled', 0],
  ['absent', 0],
  ['unavailableoffline', 0],
];

export interface SensorProbe {
  url: string;
  // the baseline Thermal probe: the simulator's sensor names need normalizing before extraction
  simThermal?: true;
  extracts: readonly Extract[];
  tags: Readonly<Record<string, string>>;
}

export type SensorPoint = Record<string, unknown>;

export type MeasurementPoints = Record<string, SensorPoint[]>;

export function pushPoint(points: MeasurementPoints, measurement: string, point: SensorPoint): void {
  (points[measurement] ??= []).push(point);
}

// Thermal routing maps vendor spellings to a canonical measurement (raw name kept in `sensor`); a
// zone word qualified by a component (`PSU0_Inlet_Temp`) is that component's, hence the deny-list.
const COMPONENT_SCOPE = '(?!.*(?:psu|ps ?\\d|hgx|gpu|swb|dom|batt|vrm|mem|dimm|pch))';
// Broader than the exporter's exact `^Ambient Temp$`: Dell publishes its chassis inlet over Redfish
// as `System Board Inlet Temp`, so anchoring that tightly would mean no Dell inlet temperature.
const INLET_TEMP_MATCH = `^${COMPONENT_SCOPE}.*(?:inlet|ambient)`;
// `outlet` is the exhaust, not a separate zone; without it Supermicro's `Outlet_Temp` is dropped.
const EXHAUST_TEMP_MATCH = `^${COMPONENT_SCOPE}.*(?:exhaust|outlet)`;
// Motherboard/board temp (Gigabyte `MB_TEMP_L/R`). Excludes inlet/exhaust so a vendor's
// `System Board Inlet Temp` stays the inlet series, not a second board reading. Per-sensor `sensor` tag.
const BOARD_TEMP_MATCH = `^${COMPONENT_SCOPE}(?!.*(?:inlet|ambient|exhaust|outlet)).*(?:mb[_ ]?temp|motherboard|mainboard|board[_ ]?temp)`;
// Group 1 is the firmware's own socket ordinal (CPU0 -> cpu="0"), not re-based. Excludes VR/DTS
// readings first (e.g. `CPU0_VR_Temp`), which would otherwise claim the cpu series.
const CPU_TEMP_MATCH = `^${COMPONENT_SCOPE}(?!.*(?:[_ ]vr(?:[_ ]|$)|dts)).*?cpu[_ ]?(\\d+)`;
// Group 1 is the vendor's rotor token (`Fan 1A Tach`->1A, `Fan0_F_Speed`->0_F); trailing tach/speed
// stripped. Prefix optional so non-`fan`-led names keep the whole token (Cisco `LOWER FAN1 F`).
const FAN_MATCH = '^(?:fan[_ ]?)?(.+?)(?:[_ ](?:tach|speed))?$';

const AMI_TOTAL_POWER_MATCH = '^total_power$';
const AMI_PSU_OUTPUT_SENSOR_MATCH = '^psu\\d+_\\d+v_pout$';
// group 1 keeps the rail with the index (`PSU0_54V_PIn` -> 0_54V): the 12V and 54V banks both count from 0
const AMI_PSU_INPUT_MATCH = '^psu(\\d+_\\d+v)_pin$';
const AMI_PSU_OUTPUT_MATCH = '^psu(\\d+_\\d+v)_pout$';

function baselineProbes(hints: VendorHints): SensorProbe[] {
  const slash = hints.baselineUrlTrailingSlash ? '/' : '';
  const chassis = hints.baselineChassisId;
  return [
    {
      url: `/redfish/v1/Chassis/${chassis}/Thermal${slash}`,
      simThermal: true,
      extracts: [
        makeExtract('bmc_inlet_temperature_celsius', 'ReadingCelsius', {
          array: 'Temperatures',
          nameKey: 'Name',
          nameMatch: INLET_TEMP_MATCH,
        }),
        makeExtract('bmc_exhaust_temperature_celsius', 'ReadingCelsius', {
          array: 'Temperatures',
          nameKey: 'Name',
          nameMatch: EXHAUST_TEMP_MATCH,
        }),
        makeExtract('bmc_board_temperature_celsius', 'ReadingCelsius', {
          array: 'Temperatures',
          nameKey: 'Name',
          nameMatch: BOARD_TEMP_MATCH,
        }),
        makeExtract('cpu_temperature_celsius', 'ReadingCelsius', {
          array: 'Temperatures',
          nameKey: 'Name',
          nameTag: 'cpu',
          nameMatch: CPU_TEMP_MATCH,
        }),
        makeExtract('fan_speed_rpm', 'Reading', {
          array: 'Fans',
          nameKey: 'Name',
          nameTag: 'fan',
          nameMatch: FAN_MATCH,
        }),
        makeExtract('sensor_fan_percent', 'CurrentReading', { array: 'Fans', nameKey: 'FanName' }),
      ],
      tags: {},
    },
    {
      url: `/redfish/v1/Chassis/${chassis}/Power${slash}`,
      extracts: [
        makeExtract('bmc_voltage_volts', 'ReadingVolts', { array: 'Voltages', nameKey: 'Name' }),
        makeExtract('sensor_psu_watts', 'PowerOutputWatts', { array: 'PowerSupplies', nameKey: 'Name' }),
        makeExtract('sensor_psu_watts', 'LastPowerOutputWatts', { array: 'PowerSupplies', nameKey: 'Name' }),
        // the whole-system reading is PowerControl[0]; later members are CPU/memory subsystems (Lenovo) or copies (Aivres).
        makeExtract('bmc_chassis_power_watts', 'PowerConsumedWatts', { array: 'PowerControl' }),
        makeExtract('psu_total_power_consumed_watts', 'PowerConsumedWatts', { array: 'PowerControl' }),
        makeExtract('psu_total_power_capacity_watts', 'PowerCapacityWatts', { array: 'PowerControl' }),
        ...psuExtracts(),
      ],
      tags: {},
    },
    // ami leaves every Power watts field null; the readings are untyped Sensors members named by rail
    ...(hints.vendor === 'ami'
      ? [
          {
            url: `/redfish/v1/Chassis/${chassis}/Sensors?$expand=.($levels=1)`,
            extracts: [
              makeExtract('bmc_chassis_power_watts', 'Reading', {
                array: 'Members',
                nameKey: 'Name',
                nameMatch: AMI_TOTAL_POWER_MATCH,
              }),
              makeExtract('sensor_psu_watts', 'Reading', {
                array: 'Members',
                nameKey: 'Name',
                nameMatch: AMI_PSU_OUTPUT_SENSOR_MATCH,
              }),
              makeExtract('psu_input_watts', 'Reading', {
                array: 'Members',
                nameKey: 'Name',
                nameTag: 'psu',
                nameMatch: AMI_PSU_INPUT_MATCH,
              }),
              makeExtract('psu_output_watts', 'Reading', {
                array: 'Members',
                nameKey: 'Name',
                nameTag: 'psu',
                nameMatch: AMI_PSU_OUTPUT_MATCH,
              }),
            ],
            tags: {},
          },
        ]
      : []),
  ];
}

// Per-PSU metrics from the PowerSupplies array the baseline Power probe already fetched — no extra
// BMC request. Both PowerOutputWatts and LastPowerOutputWatts: HPE iLO4 exposes only the latter.
function psuExtracts(): Extract[] {
  const perPsu = (measurement: string, path: string, extra: Partial<Extract> = {}): Extract =>
    makeExtract(measurement, path, {
      array: 'PowerSupplies',
      nameKey: 'Name',
      nameTag: 'psu',
      numberFromName: true,
      ...extra,
    });
  return [
    perPsu('psu_capacity_watts', 'PowerCapacityWatts'),
    perPsu('psu_input_watts', 'PowerInputWatts'),
    perPsu('psu_output_watts', 'PowerOutputWatts'),
    perPsu('psu_output_watts', 'LastPowerOutputWatts'),
    perPsu('psu_input_voltage_volts', 'LineInputVoltage'),
    perPsu('psu_health_ok', 'Status.Health', { okValue: 'OK' }),
    perPsu('psu_health_status', 'Status.Health', { asInfo: true }),
    perPsu('psu_model', 'Model', { asInfo: true }),
  ];
}

// cBMC leaves Power.PowerSupplies empty and PowerControl without a reading; the per-PSU and
// whole-system watts live in the Sensors collection instead (`POWER PSU1`, `POWER SYSTEM`).
const CISCO_SYSTEM_POWER_MATCH = '^power system$';
const CISCO_PSU_POWER_MATCH = '^power psu\\d+$';
const CISCO_PSU_POWER_TAGGED_MATCH = '^power psu(\\d+)$';

/** cBMC prefixes each sensor id with its reading type, unlike the bare ids the HGX layout uses. */
function ciscoCbmcProbes(hints: VendorHints): SensorProbe[] {
  const probes: SensorProbe[] = [];
  for (let i = 0; i < hints.gpuCount; i += 1) {
    const n = i + 1;
    const base = `/redfish/v1/Chassis/GPU_${n}/Sensors`;
    const tags = { gpu: String(i) };
    probes.push({
      url: `${base}/temperature_GPU_${n}_Temp_0`,
      extracts: [makeExtract('gpu_temperature_celsius', 'Reading')],
      tags,
    });
    probes.push({
      url: `${base}/temperature_GPU_${n}_DRAM_0_Temp_0`,
      extracts: [makeExtract('gpu_dram_temperature_celsius', 'Reading')],
      tags,
    });
    probes.push({
      url: `${base}/power_GPU_${n}_Power_0`,
      extracts: [makeExtract('gpu_power_watts', 'Reading')],
      tags,
    });
    // cBMC exposes DRAM temperature but no per-GPU DRAM power sensor, so power_GPU_N_DRAM_0_Power_0 only 404s.
    probes.push({
      url: `${base}/voltage_GPU_${n}_Voltage_0`,
      extracts: [makeExtract('gpu_voltage_volts', 'Reading')],
      tags,
    });
    probes.push({
      url: `${base}/energy_GPU_${n}_Energy_0`,
      extracts: [makeExtract('gpu_energy_joules', 'Reading')],
      tags,
    });
  }
  // One $expand read of the Sensors collection carries every PSU and the whole-system watts,
  // which the legacy Power endpoint leaves empty on cBMC.
  probes.push({
    url: `/redfish/v1/Chassis/${hints.baselineChassisId}/Sensors?$expand=.($levels=1)`,
    extracts: [
      makeExtract('bmc_chassis_power_watts', 'Reading', {
        array: 'Members',
        nameKey: 'Name',
        nameMatch: CISCO_SYSTEM_POWER_MATCH,
      }),
      makeExtract('sensor_psu_watts', 'Reading', {
        array: 'Members',
        nameKey: 'Name',
        nameMatch: CISCO_PSU_POWER_MATCH,
      }),
      makeExtract('psu_output_watts', 'Reading', {
        array: 'Members',
        nameKey: 'Name',
        nameTag: 'psu',
        nameMatch: CISCO_PSU_POWER_TAGGED_MATCH,
      }),
    ],
    tags: {},
  });
  return probes;
}

// Aivres and AMI-stack HGX GPUs live under GraphicsControllers, not Systems/Processors, so the
// ProcessorMetrics/processor-info probes never reach them; their identity/health/util/clock/ECC is read from this body.
function graphicsControllerProbes(hints: VendorHints): SensorProbe[] {
  const probes: SensorProbe[] = [];
  for (let n = 0; n < hints.gpuCount; n += 1) {
    probes.push({
      url: `/redfish/v1/Systems/1/GraphicsControllers/GPU${n}`,
      extracts: [
        makeExtract('gpu_temperature_celsius', 'Oem.Public.Temperature'),
        makeExtract('gpu_temperature_celsius', 'Oem.Temperature'),
        makeExtract('gpu_temperature_margin_celsius', 'Oem.Public.TlimitTemp'),
        makeExtract('gpu_power_watts', 'Oem.Public.PowerWatts'),
        makeExtract('gpu_power_watts', 'PowerWatts'),
        makeExtract('gpu_sm_utilization_percent', 'Oem.Public.GPUUtilization'),
        makeExtract('gpu_operating_speed_mhz', 'Oem.Public.OperatingSpeedMHz'),
        makeExtract('gpu_ecc_correctable_errors_total', 'Oem.Public.EccCorrectableErrorCount'),
        makeExtract('gpu_ecc_uncorrectable_errors_total', 'Oem.Public.EccUnCorrectableErrorCount'),
        makeExtract('gpu_model', 'Model', { asInfo: true }),
        makeExtract('gpu_manufacturer', 'Manufacturer', { asInfo: true }),
        makeExtract('gpu_serial', 'SerialNumber', { asInfo: true }),
        makeExtract('gpu_device', 'Oem.Public.GPU_UUID', { asInfo: true }),
        makeExtract('gpu_device', 'Oem.Public.GPUUUID', { asInfo: true }),
        makeExtract('gpu_state', 'Status.State', { valueMap: REDFISH_STATE_MAP }),
        makeExtract('gpu_health_ok', 'Status.Health', { valueMap: REDFISH_HEALTH_MAP }),
      ],
      tags: { gpu: String(n) },
    });
  }
  return probes;
}

function nvidiaHgxProbes(hints: VendorHints): SensorProbe[] {
  const probes: SensorProbe[] = [];
  hints.gpuChassisIds.forEach((hgx, i) => {
    const base = `/redfish/v1/Chassis/${hgx}/Sensors`;
    const tags = { gpu: String(i) };
    probes.push({
      url: `${base}/${hgx}_TEMP_0`,
      extracts: [makeExtract('gpu_temperature_celsius', 'Reading')],
      tags,
    });
    // TEMP_1 is the thermal margin (°C below the slowdown limit), not a second die temp:
    // it inversely tracks TEMP_0 and TEMP_0+TEMP_1 pins to the ~87°C throttle threshold.
    probes.push({
      url: `${base}/${hgx}_TEMP_1`,
      extracts: [makeExtract('gpu_temperature_margin_celsius', 'Reading')],
      tags,
    });
    probes.push({
      url: `${base}/${hgx}_DRAM_0_Temp_0`,
      extracts: [makeExtract('gpu_dram_temperature_celsius', 'Reading')],
      tags,
    });
    probes.push({
      url: `${base}/${hgx}_Power_0`,
      extracts: [makeExtract('gpu_power_watts', 'Reading')],
      tags,
    });
    probes.push({
      url: `${base}/${hgx}_DRAM_0_Power_0`,
      extracts: [makeExtract('gpu_dram_power_watts', 'Reading')],
      tags,
    });
    probes.push({
      url: `${base}/${hgx}_Voltage_0`,
      extracts: [makeExtract('gpu_voltage_volts', 'Reading')],
      tags,
    });
    probes.push({
      url: `${base}/${hgx}_Energy_0`,
      extracts: [makeExtract('gpu_energy_joules', 'Reading')],
      tags,
    });
  });
  return probes;
}

// NVSwitch (HGX): temperature only — EnvironmentMetrics has no power/energy, no Links.Processors.
// Tagged by ordinal; independent of gpuLayout, driven off the discovered nvswitchChassisIds.
function nvswitchProbes(hints: VendorHints): SensorProbe[] {
  return hints.nvswitchChassisIds.map((sw, i) => ({
    url: `/redfish/v1/Chassis/${sw}/Sensors/${sw}_TEMP_0`,
    extracts: [makeExtract('nvswitch_temperature_celsius', 'Reading')],
    tags: { nvswitch: String(i) },
  }));
}

function supermicroAspeedProbes(hints: VendorHints): SensorProbe[] {
  return hints.gpuSlots.map((slot, i) => ({
    url: `/redfish/v1/Chassis/1/Sensors/GPU${slot}Temp`,
    extracts: [makeExtract('gpu_temperature_celsius', 'Reading')],
    tags: { gpu: String(i) },
  }));
}

function dellIdrac9Probes(_hints: VendorHints): SensorProbe[] {
  return [
    {
      url: '/redfish/v1/Systems/System.Embedded.1/Oem/Dell/DellGPUSensors',
      extracts: [
        makeExtract('gpu_temperature_celsius', 'PrimaryGPUTemperatureCelsius', {
          array: 'Members',
          nameKey: 'DeviceID',
          nameTag: 'gpu',
          rankNumericTag: true,
        }),
        makeExtract('gpu_dram_temperature_celsius', 'MemoryTemperatureCelsius', {
          array: 'Members',
          nameKey: 'DeviceID',
          nameTag: 'gpu',
          rankNumericTag: true,
        }),
        makeExtract('gpu_power_watts', 'PowerConsumptionmW', {
          array: 'Members',
          nameKey: 'DeviceID',
          nameTag: 'gpu',
          scale: 0.001,
          rankNumericTag: true,
        }),
      ],
      tags: {},
    },
  ];
}

// Temperature has no GPU-named sensor and no ProcessorMetrics on this firmware, so it comes from the
// discovered PCIe-slot sensor (gpuTempSensorPaths), omitted per-GPU when discovery found none.
function lenovoXccProbes(hints: VendorHints): SensorProbe[] {
  const probes: SensorProbe[] = [];
  for (let i = 0; i < hints.gpuCount; i += 1) {
    const n = i + 1;
    const tags = { gpu: String(i) };
    const tempPath = hints.gpuTempSensorPaths[i];
    if (tempPath !== undefined && tempPath !== '') {
      probes.push({
        url: tempPath,
        extracts: [makeExtract('gpu_temperature_celsius', 'Reading')],
        tags,
      });
    }
    probes.push({
      url: `/redfish/v1/Chassis/1/Sensors/GPU${n}_Power`,
      extracts: [makeExtract('gpu_power_watts', 'Reading')],
      tags,
    });
  }
  return probes;
}

// Ranks each path by the first integer in its trailing segment ("Video.Slot.21-1" → 21,
// "GPU_SXM_1" → 1), so ProcessorMetrics and layout probes give the same physical GPU one identity.
function rankByNumber(values: readonly string[]): Map<string, string> {
  const parsed = new Map<string, number>();
  for (const value of values) {
    const segment = value.replace(/\/+$/, '').split('/').pop() ?? '';
    const match = /\d+/.exec(segment);
    if (match !== null) parsed.set(value, Number.parseInt(match[0], 10));
  }
  const ordered = [...new Set(parsed.values())].sort((a, b) => a - b);
  const out = new Map<string, string>();
  for (const [value, num] of parsed) out.set(value, String(ordered.indexOf(num)));
  return out;
}

// Candidates for each GPU's ProcessorMetrics body; no model populates all, and an absent field
// yields no point. CoreVoltage is an excerpt object — the bare key would silently emit nothing.
const PROCESSOR_METRICS_EXTRACTS: readonly Extract[] = [
  makeExtract('gpu_bandwidth_percent', 'BandwidthPercent'),
  makeExtract('gpu_operating_speed_mhz', 'OperatingSpeedMHz'),
  makeExtract('gpu_core_voltage_volts', 'CoreVoltage.Reading'),
  makeExtract('gpu_pcie_correctable_errors_total', 'PCIeErrors.CorrectableErrorCount'),
  makeExtract('gpu_pcie_fatal_errors_total', 'PCIeErrors.FatalErrorCount'),
  makeExtract('gpu_pcie_nonfatal_errors_total', 'PCIeErrors.NonFatalErrorCount'),
  // Present on AMI/Cisco, absent on Dell; reading the exporter's own JSONPaths beat payload
  // inspection, which gave no hint these exist.
  makeExtract('gpu_ecc_correctable_errors_total', 'CacheMetricsTotal.LifeTime.CorrectableECCErrorCount'),
  makeExtract('gpu_ecc_uncorrectable_errors_total', 'CacheMetricsTotal.LifeTime.UncorrectableECCErrorCount'),
  makeExtract('gpu_sm_utilization_percent', 'Oem.Nvidia.SMUtilizationPercent'),
  makeExtract('gpu_tensor_core_activity_percent', 'Oem.Nvidia.TensorCoreActivityPercent'),
  // Precision counters are MMA utilization: HMMA=half-precision (fp16), DMMA=double (fp64). IMMA
  // (integer) has no exporter counterpart. fp32 has no MMA counter; HGX B300 firmware exposes it directly.
  makeExtract('gpu_fp16_activity_percent', 'Oem.Nvidia.HMMAUtilizationPercent'),
  makeExtract('gpu_fp32_activity_percent', 'Oem.Nvidia.FP32ActivityPercent'),
  makeExtract('gpu_fp64_activity_percent', 'Oem.Nvidia.DMMAUtilizationPercent'),
  makeExtract('gpu_pcie_rx_bandwidth_gbps', 'Oem.Nvidia.PCIeRawRxBandwidthGbps'),
  makeExtract('gpu_pcie_tx_bandwidth_gbps', 'Oem.Nvidia.PCIeRawTxBandwidthGbps'),
  // Oem.Nvidia names Gbps so needs no scale. Oem.Dell's NVLink{Rx,Tx}Throughput stays out: a bare
  // "Throughput" with no documented unit would risk wrong-magnitude data on the same series.
  makeExtract('gpu_nvlink_rx_bandwidth_gbps', 'Oem.Nvidia.NVLinkRawRxBandwidthGbps'),
  makeExtract('gpu_nvlink_tx_bandwidth_gbps', 'Oem.Nvidia.NVLinkRawTxBandwidthGbps'),
  makeExtract('gpu_graphics_engine_activity_percent', 'Oem.Nvidia.GraphicsEngineActivityPercent'),
];

// Per-GPU identity from the Processor resource, not its Metrics child (no UUID on Dell); one extra
// GET per GPU per cycle for data that changes only on a hardware swap.
function processorInfoProbes(hints: VendorHints): SensorProbe[] {
  const rank = rankByNumber(hints.gpuProcessorPaths);
  return hints.gpuProcessorPaths.map((path) => {
    const trimmed = path.replace(/\/+$/, '');
    return {
      url: trimmed,
      extracts: [
        makeExtract('gpu_model', 'Model', { asInfo: true }),
        makeExtract('gpu_manufacturer', 'Manufacturer', { asInfo: true }),
        makeExtract('gpu_serial', 'SerialNumber', { asInfo: true }),
        makeExtract('gpu_device', 'UUID', { asInfo: true }),
        makeExtract('gpu_state', 'Status.State', { valueMap: REDFISH_STATE_MAP }),
        makeExtract('gpu_health_ok', 'Status.Health', { valueMap: REDFISH_HEALTH_MAP }),
      ],
      tags: { gpu: rank.get(path) ?? trimmed.split('/').pop() ?? '' },
    };
  });
}

// Per-drive identity and health from the Drive resource; the `drive` tag is the member id. No
// drive_smart_*: vendor-Oem and non-uniform (Dell a further GET per drive, Lenovo a POST, AMI none).
function driveProbes(hints: VendorHints): SensorProbe[] {
  return hints.drivePaths.map((path) => {
    const trimmed = path.replace(/\/+$/, '');
    return {
      url: trimmed,
      extracts: [
        makeExtract('drive_size_bytes', 'CapacityBytes'),
        makeExtract('drive_life_left_percent', 'PredictedMediaLifeLeftPercent'),
        makeExtract('drive_model', 'Model', { asInfo: true }),
        makeExtract('drive_serial', 'SerialNumber', { asInfo: true }),
        makeExtract('drive_media_type', 'MediaType', { asInfo: true }),
        makeExtract('drive_health', 'Status.Health', { asInfo: true }),
        makeExtract('drive_failure_predicted', 'FailurePredicted', { asInfo: true }),
      ],
      tags: { drive: trimmed.split('/').pop() ?? '' },
    };
  });
}

/** Per-NIC identity, link state and speed from EthernetInterfaces. */
function nicProbes(hints: VendorHints): SensorProbe[] {
  return hints.nicPaths.map((path) => {
    const trimmed = path.replace(/\/+$/, '');
    return {
      url: trimmed,
      // Two firmware shapes per field: EthernetInterface (SpeedMbps/MACAddress) and Cisco's
      // NetworkPort (CurrentLinkSpeedMbps and a MAC held in AssociatedNetworkAddresses[]).
      extracts: [
        makeExtract('nic_speed_mbps', 'SpeedMbps'),
        makeExtract('nic_speed_mbps', 'CurrentLinkSpeedMbps'),
        makeExtract('nic_mac_address', 'MACAddress', { asInfo: true }),
        makeExtract('nic_mac_address', 'AssociatedNetworkAddresses.0', { asInfo: true }),
        makeExtract('nic_link_status', 'LinkStatus', { asInfo: true }),
        makeExtract('nic_health', 'Status.Health', { asInfo: true }),
      ],
      tags: { nic: nicTag(trimmed) },
    };
  });
}

// A NetworkPort's own id repeats across adapters (both hold NetworkPort_0), so qualify it with the
// adapter to keep the series distinct; EthernetInterface paths keep their unique trailing id.
function nicTag(trimmed: string): string {
  const parts = trimmed.split('/');
  const adapterIdx = parts.indexOf('NetworkAdapters');
  if (adapterIdx !== -1 && parts[adapterIdx + 1] !== undefined) {
    return `${parts[adapterIdx + 1]}_${parts[parts.length - 1]}`;
  }
  return parts[parts.length - 1] ?? '';
}

// Per-CPU inventory from the host Processors members. `cpu` is a 1-based ordinal over the sorted
// paths, not the member id: AMI's DevType1_CPU0/DevType1_CPU1 both parse to 1 and collapse.
function cpuInfoProbes(hints: VendorHints): SensorProbe[] {
  const ordinal = pathOrdinals(hints.cpuProcessorPaths);
  return hints.cpuProcessorPaths.map((path) => {
    const trimmed = path.replace(/\/+$/, '');
    return {
      url: trimmed,
      extracts: [
        makeExtract('cpu_model', 'Model', { asInfo: true }),
        makeExtract('cpu_manufacturer', 'Manufacturer', { asInfo: true }),
        makeExtract('cpu_state', 'Status.State', { valueMap: REDFISH_STATE_MAP }),
        makeExtract('cpu_health_ok', 'Status.Health', { valueMap: REDFISH_HEALTH_MAP }),
      ],
      tags: { cpu: ordinal.get(path) ?? trimmed.split('/').pop() ?? '' },
    };
  });
}

/** 1-based position over member paths ordered by embedded number, then id, then full path. */
function pathOrdinals(paths: readonly string[]): Map<string, string> {
  const keyed = paths.map((path) => {
    const segment = path.replace(/\/+$/, '').split('/').pop() ?? '';
    const match = /\d+/.exec(segment);
    return { path, segment, num: match === null ? Number.MAX_SAFE_INTEGER : Number.parseInt(match[0], 10) };
  });
  keyed.sort((a, b) => a.num - b.num || compareText(a.segment, b.segment) || compareText(a.path, b.path));
  const out = new Map<string, string>();
  keyed.forEach((entry, index) => out.set(entry.path, String(index + 1)));
  return out;
}

/** Byte order, not locale order: buildScrapePlan's output has to be stable across hosts. */
function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Utilization/activity, one GET per GPU, additive to the layout probes that read thermal/power.
// Omits TemperatureCelsius and ConsumedPowerWatt: the layout probe already emits those series.
function processorMetricsProbes(hints: VendorHints): SensorProbe[] {
  // XCC lists GPU processors but exposes no ProcessorMetrics child (GPU telemetry is the PCIe-slot
  // sensor in gpuTempSensorPaths), so a probe here only 404s.
  if (hints.gpuLayout === GpuLayout.LENOVO_XCC) return [];
  const rank = rankByNumber(hints.gpuProcessorPaths);
  return hints.gpuProcessorPaths.map((path) => {
    const trimmed = path.replace(/\/+$/, '');
    return {
      url: `${trimmed}/ProcessorMetrics`,
      extracts: PROCESSOR_METRICS_EXTRACTS,
      tags: { gpu: rank.get(path) ?? trimmed.split('/').pop() ?? '' },
    };
  });
}

const GPU_LAYOUT_PROBES: Partial<Record<GpuLayout, (hints: VendorHints) => SensorProbe[]>> = {
  [GpuLayout.DELL_IDRAC9]: dellIdrac9Probes,
  [GpuLayout.LENOVO_XCC]: lenovoXccProbes,
  [GpuLayout.CISCO_CBMC]: ciscoCbmcProbes,
  [GpuLayout.GRAPHICS_CONTROLLER]: graphicsControllerProbes,
  [GpuLayout.SUPERMICRO_ASPEED]: supermicroAspeedProbes,
  [GpuLayout.NVIDIA_HGX]: nvidiaHgxProbes,
};

export function buildScrapePlan(hints: VendorHints): SensorProbe[] {
  const plan = baselineProbes(hints);
  const builder = GPU_LAYOUT_PROBES[hints.gpuLayout];
  if (builder !== undefined) plan.push(...builder(hints));
  plan.push(...nvswitchProbes(hints));
  plan.push(...processorMetricsProbes(hints));
  plan.push(...processorInfoProbes(hints));
  plan.push(...cpuInfoProbes(hints));
  plan.push(...driveProbes(hints));
  plan.push(...nicProbes(hints));
  return plan;
}

// Interval tiers: `sensors` live telemetry, `health` slower drive/NIC, `inventory` near-static.
// Single source of truth: a new member propagates to MonitoringGroup and the schema z.enum, not a silent 400.
export const SCRAPE_GROUPS = ['sensors', 'health', 'inventory'] as const;
export type ScrapeGroup = (typeof SCRAPE_GROUPS)[number];

export function buildGroupedScrapePlan(hints: VendorHints): Record<ScrapeGroup, SensorProbe[]> {
  const gpu = GPU_LAYOUT_PROBES[hints.gpuLayout];
  return {
    sensors: [
      ...baselineProbes(hints),
      ...(gpu !== undefined ? gpu(hints) : []),
      ...nvswitchProbes(hints),
      ...processorMetricsProbes(hints),
    ],
    health: [...driveProbes(hints), ...nicProbes(hints)],
    inventory: [...processorInfoProbes(hints), ...cpuInfoProbes(hints)],
  };
}

function dig(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const part of dotted.split('.')) {
    // A numeric segment indexes an array (Cisco's NetworkPort holds its MAC in an array).
    if (Array.isArray(cur)) {
      const idx = Number(part);
      cur = Number.isInteger(idx) && idx >= 0 && idx < cur.length ? cur[idx] : null;
      continue;
    }
    if (!isRecord(cur)) return null;
    const next = cur[part];
    cur = next === undefined ? null : next;
  }
  return cur;
}

const FIRST_INT = /\d+/;

// Case-insensitive, cached: the exporter lowercases before matching, and buildScrapePlan stays
// pure by carrying the pattern as a string, so the RegExp is compiled here rather than stored.
const nameMatcherCache = new Map<string, RegExp>();
function nameMatcher(pattern: string): RegExp {
  let re = nameMatcherCache.get(pattern);
  if (re === undefined) {
    re = new RegExp(pattern, 'i');
    nameMatcherCache.set(pattern, re);
  }
  return re;
}

function numericRankMap(elements: readonly unknown[], nameKey: string): Map<unknown, string> {
  const parsed: Array<[unknown, number]> = [];
  for (const element of elements) {
    if (!isRecord(element)) continue;
    const raw = element[nameKey];
    if (raw === undefined || raw === null) continue;
    const match = FIRST_INT.exec(String(raw));
    if (match === null) continue;
    parsed.push([raw, Number.parseInt(match[0], 10)]);
  }
  const uniqueSorted = Array.from(new Set(parsed.map(([, n]) => n))).sort((a, b) => a - b);
  const rankOf = new Map<number, number>();
  uniqueSorted.forEach((n, idx) => rankOf.set(n, idx));
  const result = new Map<unknown, string>();
  for (const [raw, n] of parsed) {
    const rank = rankOf.get(n);
    if (rank !== undefined) result.set(raw, String(rank));
  }
  return result;
}

export function extractPoints(body: Record<string, unknown>, probe: SensorProbe): MeasurementPoints {
  const out: MeasurementPoints = {};
  // Extracts sharing a measurement are firmware-variant candidates; a device can populate more than
  // one (Dell exposes PowerOutputWatts and LastPowerOutputWatts), so first populated wins per tag set.
  const claimed = new Set<string>();
  const signature = (measurement: string, point: SensorPoint): string =>
    JSON.stringify([
      measurement,
      ...Object.keys(point)
        .filter((k) => k !== 'value' && k !== 'info')
        .sort()
        .map((k) => [k, String(point[k])]),
    ]);
  for (const ex of probe.extracts) {
    let elements: readonly unknown[];
    if (ex.array === null) {
      elements = [body];
    } else {
      const arr = body[ex.array];
      if (!Array.isArray(arr)) continue;
      elements = arr;
    }
    const rankMap = ex.rankNumericTag && ex.nameKey !== null ? numericRankMap(elements, ex.nameKey) : null;
    const points: SensorPoint[] = [];
    let index = -1;
    for (const element of elements) {
      index += 1;
      if (!isRecord(element)) continue;
      const raw = dig(element, ex.valuePath);
      // Routed extracts drop non-matching elements outright rather than emitting them under a
      // generic name, because the exporter's redfish path has no generic temperature metric.
      const nameMatch = ex.nameMatch ?? null;
      if (nameMatch !== null) {
        if (ex.nameKey === null) continue;
        const nameValue = element[ex.nameKey];
        if (nameValue === null || nameValue === undefined) continue;
        if (nameMatcher(nameMatch).exec(String(nameValue)) === null) continue;
      }
      const dimensionTags = (): SensorPoint => {
        const tags: SensorPoint = { ...probe.tags };
        if (ex.nameKey === null) return tags;
        const nameValue = element[ex.nameKey];
        if (nameValue === null || nameValue === undefined) return tags;
        if (nameMatch !== null) {
          const m = nameMatcher(nameMatch).exec(String(nameValue));
          if (m !== null) {
            // Group 1 is the dimension when the pattern captures one (cpu, fan); otherwise the
            // exporter keeps the vendor's raw name, which is what its `sensor` label holds.
            tags[ex.nameTag] = m[1] !== undefined ? m[1] : nameValue;
            return tags;
          }
        }
        const ranked = rankMap?.get(nameValue);
        if (ranked !== undefined) {
          tags[ex.nameTag] = ranked;
        } else if (ex.numberFromName === true) {
          // Fall back to the array position, not the raw name: HPE names every supply
          // "HpServerPowerSupply", so the name alone would collapse them onto one series.
          const match = /\d+/.exec(String(nameValue));
          tags[ex.nameTag] = match !== null ? match[0] : String(index + 1);
        } else {
          tags[ex.nameTag] = nameValue;
        }
        return tags;
      };
      if (ex.asInfo) {
        // Booleans are stringified (lowercase, matching the exporter's CHAR item), not skipped. The
        // sample is 1 for ANY non-empty payload (Python truthiness) — it marks "a reading exists", not "true".
        const text = typeof raw === 'string' ? raw : typeof raw === 'boolean' ? String(raw) : null;
        if (text === null) continue;
        const infoPoint: SensorPoint = {
          ...dimensionTags(),
          value: text,
          info: text !== '' ? 1 : 0,
        };
        const infoSig = signature(ex.measurement, infoPoint);
        if (claimed.has(infoSig)) continue;
        claimed.add(infoSig);
        points.push(infoPoint);
        continue;
      }
      const valueMap = ex.valueMap ?? null;
      let value: number;
      if (valueMap !== null) {
        const mapped = applyValueMap(raw, valueMap);
        if (mapped === null) continue;
        value = mapped;
      } else if (ex.okValue !== null) {
        if (raw === null || raw === undefined) continue;
        value = String(raw) === ex.okValue ? 1 : 0;
      } else {
        const numeric = coerceFloat(raw);
        if (numeric === null) continue;
        value = canonicalNumeric(numeric * ex.scale);
      }
      const point: SensorPoint = dimensionTags();
      const sig = signature(ex.measurement, point);
      if (claimed.has(sig)) continue;
      claimed.add(sig);
      point.value = value;
      points.push(point);
    }
    if (points.length > 0) {
      if (out[ex.measurement] === undefined) out[ex.measurement] = [];
      out[ex.measurement].push(...points);
    }
  }
  return out;
}
