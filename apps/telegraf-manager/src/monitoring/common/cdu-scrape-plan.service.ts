// `$expand` inlines `Members[]`; `okValue` turns status strings into 1.0/0.0 gauges (e.g. `cdu_leak_detector_ok == 0` means a leak).
import type { ServerGroup } from '../telegraf/telegraf-config-renderer.service';

import { makeExtract, type SensorProbe } from './scrape-plan.service';

const CDU = '/redfish/v1/ThermalEquipment/CDUs/1';
const EXPAND = '?$expand=*($levels=1)';

// fast = 1m items (leak detectors, pumps, reservoirs, psus); slow = 5m items
export type CduScrapeTier = 'fast' | 'slow';

// the scrape group the rendered config posts for each tier, so renderer and collector can't disagree
export const CDU_TIER_GROUPS = { fast: 'chassis_status', slow: 'sensors' } as const satisfies Record<
  CduScrapeTier,
  ServerGroup
>;

const member = (nameTag: string) => ({ array: 'Members', nameKey: 'Id', nameTag });

function slowProbes(): SensorProbe[] {
  return [
    {
      url: CDU,
      extracts: [
        makeExtract('cdu_health_ok', 'Status.Health', { okValue: 'OK' }),
        makeExtract('cdu_health_rollup_ok', 'Status.HealthRollup', { okValue: 'OK' }),
        makeExtract('cdu_state_ok', 'Status.State', { okValue: 'Enabled' }),
        makeExtract('cdu_cooling_capacity_watts', 'CoolingCapacityWatts'),
        makeExtract('cdu_firmware', 'FirmwareVersion', { asInfo: true }),
        makeExtract('cdu_model', 'Model', { asInfo: true }),
        makeExtract('cdu_serial', 'SerialNumber', { asInfo: true }),
      ],
      tags: {},
    },
    {
      url: `${CDU}/EnvironmentMetrics`,
      extracts: [
        makeExtract('cdu_ambient_temp_celsius', 'TemperatureCelsius.Reading'),
        makeExtract('cdu_humidity_percent', 'HumidityPercent.Reading'),
        makeExtract('cdu_absolute_humidity_grams_per_m3', 'AbsoluteHumidity.Reading'),
        makeExtract('cdu_env_dewpoint_celsius', 'DewPointCelsius.Reading'),
        makeExtract('cdu_power_watts', 'PowerWatts.Reading'),
        makeExtract('cdu_energy_kwh', 'EnergykWh.Reading'),
      ],
      tags: {},
    },
    {
      url: `${CDU}/Oem/Operation`,
      extracts: [makeExtract('cdu_operation_mode', 'OperationMode', { asInfo: true })],
      tags: {},
    },
    {
      url: `${CDU}/PrimaryCoolantConnectors/1`,
      extracts: [
        makeExtract('cdu_primary_supply_temp_celsius', 'SupplyTemperatureCelsius.Reading'),
        makeExtract('cdu_primary_return_temp_celsius', 'ReturnTemperatureCelsius.Reading'),
        makeExtract('cdu_primary_delta_temp_celsius', 'DeltaTemperatureCelsius.Reading'),
        makeExtract('cdu_primary_supply_pressure_kpa', 'SupplyPressurekPa.Reading'),
        makeExtract('cdu_primary_return_pressure_kpa', 'ReturnPressurekPa.Reading'),
        makeExtract('cdu_primary_delta_pressure_kpa', 'DeltaPressurekPa.Reading'),
        makeExtract('cdu_primary_flow_lpm', 'FlowLitersPerMinute.Reading'),
        makeExtract('cdu_primary_heat_removed_kw', 'HeatRemovedkW.Reading'),
      ],
      tags: {},
    },
    {
      url: `${CDU}/SecondaryCoolantConnectors/1`,
      extracts: [
        makeExtract('cdu_secondary_supply_temp_celsius', 'SupplyTemperatureCelsius.Reading'),
        makeExtract('cdu_secondary_return_temp_celsius', 'ReturnTemperatureCelsius.Reading'),
        makeExtract('cdu_secondary_delta_temp_celsius', 'DeltaTemperatureCelsius.Reading'),
        makeExtract('cdu_secondary_supply_temp_setpoint_celsius', 'SupplyTemperatureControlCelsius.SetPoint'),
        makeExtract('cdu_secondary_supply_pressure_kpa', 'SupplyPressurekPa.Reading'),
        makeExtract('cdu_secondary_return_pressure_kpa', 'ReturnPressurekPa.Reading'),
        makeExtract('cdu_secondary_delta_pressure_kpa', 'DeltaPressurekPa.Reading'),
        makeExtract('cdu_secondary_delta_pressure_setpoint_kpa', 'DeltaPressureControlkPa.SetPoint'),
        makeExtract('cdu_secondary_flow_lpm', 'FlowLitersPerMinute.Reading'),
        makeExtract('cdu_secondary_heat_removed_kw', 'HeatRemovedkW.Reading'),
      ],
      tags: {},
    },
    {
      url: '/redfish/v1/Chassis/1/Sensors/PrimaryDewPointCelsius',
      extracts: [makeExtract('cdu_primary_dewpoint_celsius', 'Reading')],
      tags: {},
    },
    {
      url: '/redfish/v1/Chassis/1/Sensors/SecondaryDewPointCelsius',
      extracts: [makeExtract('cdu_secondary_dewpoint_celsius', 'Reading')],
      tags: {},
    },
    {
      url: '/redfish/v1/Chassis/1/Controls/ChillerSupplyValve1',
      extracts: [
        makeExtract('cdu_valve_position_percent', 'Sensor.Reading'),
        makeExtract('cdu_valve_setpoint_percent', 'SetPoint'),
        makeExtract('cdu_valve_health_ok', 'Status.Health', { okValue: 'OK' }),
        makeExtract('cdu_valve_mode', 'ControlMode', { asInfo: true }),
      ],
      tags: {},
    },
    {
      url: '/redfish/v1/Managers/CDU',
      extracts: [makeExtract('cdu_manager_health_ok', 'Status.Health', { okValue: 'OK' })],
      tags: {},
    },
    {
      url: `${CDU}/LeakDetection`,
      extracts: [makeExtract('cdu_leak_health_ok', 'Status.Health', { okValue: 'OK' })],
      tags: {},
    },
  ];
}

function fastProbes(): SensorProbe[] {
  return [
    {
      url: `${CDU}/LeakDetection/LeakDetectors${EXPAND}`,
      extracts: [
        makeExtract('cdu_leak_detector_ok', 'DetectorState', { ...member('detector'), okValue: 'OK' }),
        makeExtract('cdu_leak_detector_health_ok', 'Status.Health', { ...member('detector'), okValue: 'OK' }),
        makeExtract('cdu_leak_detector_enabled_ok', 'Status.State', { ...member('detector'), okValue: 'Enabled' }),
      ],
      tags: {},
    },
    {
      url: `${CDU}/Pumps${EXPAND}`,
      extracts: [
        makeExtract('cdu_pump_speed_percent', 'PumpSpeedPercent.Reading', member('pump')),
        makeExtract('cdu_pump_speed_rpm', 'PumpSpeedPercent.SpeedRPM', member('pump')),
        makeExtract('cdu_pump_speed_setpoint_percent', 'SpeedControlPercent.SetPoint', member('pump')),
        makeExtract('cdu_pump_service_hours', 'ServiceHours', member('pump')),
        makeExtract('cdu_pump_health_ok', 'Status.Health', { ...member('pump'), okValue: 'OK' }),
        makeExtract('cdu_pump_state_ok', 'Status.State', { ...member('pump'), okValue: 'Enabled' }),
        makeExtract('cdu_pump_control_mode', 'SpeedControlPercent.ControlMode', { ...member('pump'), asInfo: true }),
      ],
      tags: {},
    },
    {
      url: `${CDU}/Reservoirs${EXPAND}`,
      extracts: [
        makeExtract('cdu_reservoir_capacity_liters', 'CapacityLiters', member('reservoir')),
        makeExtract('cdu_reservoir_level_ok', 'FluidLevelStatus', { ...member('reservoir'), okValue: 'OK' }),
        makeExtract('cdu_reservoir_health_ok', 'Status.Health', { ...member('reservoir'), okValue: 'OK' }),
        makeExtract('cdu_reservoir_state_ok', 'Status.State', { ...member('reservoir'), okValue: 'Enabled' }),
      ],
      tags: {},
    },
    {
      url: `/redfish/v1/Chassis/1/PowerSubsystem/PowerSupplies${EXPAND}`,
      extracts: [
        makeExtract('cdu_psu_health_ok', 'Status.Health', { ...member('psu'), okValue: 'OK' }),
        makeExtract('cdu_psu_state_ok', 'Status.State', { ...member('psu'), okValue: 'Enabled' }),
      ],
      tags: {},
    },
  ];
}

export function buildCduScrapePlan(tier?: CduScrapeTier): SensorProbe[] {
  if (tier === 'fast') return fastProbes();
  if (tier === 'slow') return slowProbes();
  return [...slowProbes(), ...fastProbes()];
}

export interface CduMeasurementEntry {
  readonly name: string;
  readonly tag: string | null;
  readonly info: boolean;
}

export function cduMeasurements(tier?: CduScrapeTier): CduMeasurementEntry[] {
  const seen = new Map<string, CduMeasurementEntry>();
  for (const probe of buildCduScrapePlan(tier)) {
    for (const ex of probe.extracts) {
      if (!seen.has(ex.measurement)) {
        seen.set(ex.measurement, { name: ex.measurement, tag: ex.nameKey ? ex.nameTag : null, info: ex.asInfo });
      }
    }
  }
  return Array.from(seen.values());
}
