import { describe, expect, it } from 'vitest';

import { defaultVendorHints } from '../device-vendor-hints';
import { chassisStatusTasks, inventoryTasks } from '../redfish-chassis';

const dell = { ...defaultVendorHints(), vendor: 'dell', baselineChassisId: 'System.Embedded.1' };

function sensorsTask(vendor: string) {
  return chassisStatusTasks({ ...dell, vendor }).find((task) => task.url.includes('/Sensors'));
}

describe('redfish chassis tasks', () => {
  it('reads the sensors collection only on vendors whose collection carries those readings, so nothing else pays for it', () => {
    expect(sensorsTask('dell')?.url).toBe('/redfish/v1/Chassis/System.Embedded.1/Sensors?$expand=.($levels=1)');
    expect(sensorsTask('lenovo')).toBeDefined();
    expect(sensorsTask('supermicro')).toBeUndefined();
    expect(sensorsTask('')).toBeUndefined();
  });

  // members as captured from an idrac9 r760xa, an xcc3 sr680a and an idrac10 xe9780
  it('maps readings by type and units, ignoring xcc watts labelled Current and fan rpm labelled AirFlow', () => {
    const points = sensorsTask('dell')?.parse({
      Members: [
        { Name: 'PS1 Current 1', ReadingType: 'Current', ReadingUnits: 'A', Reading: 2.2, Status: { Health: 'OK' } },
        { Name: 'System Board CPU Usage', ReadingType: 'Percent', ReadingUnits: '%', Reading: 140 },
        { Name: 'Sys Power', ReadingType: 'Current', ReadingUnits: 'Watts', Reading: 1800 },
        { Name: 'System Air Flow', ReadingType: 'AirFlow', ReadingUnits: 'CFM', Reading: 450 },
        { Name: 'SystemAirFlow', ReadingType: 'AirFlow', ReadingUnits: '[ft_i]3/min', Reading: 1913 },
        { Name: 'Fan 1 Tach', ReadingType: 'AirFlow', ReadingUnits: 'RPM', Reading: 9000 },
        { Name: 'Inlet Temp', ReadingType: 'Temperature', Reading: 22, Status: { Health: 'Warning' } },
      ],
    });

    expect(points).toEqual({
      bmc_current_amps: [{ component: 'bmc', metric_type: 'current', sensor: 'PS1 Current 1', value: 2.2 }],
      bmc_sensor_status: [{ component: 'bmc', metric_type: 'status', sensor: 'PS1 Current 1', value: 1 }],
      bmc_utilization_percent: [
        { component: 'bmc', metric_type: 'utilization', sensor: 'System Board CPU Usage', value: 100 },
      ],
      bmc_airflow_cfm: [
        { component: 'bmc', metric_type: 'airflow', sensor: 'System Air Flow', value: 450 },
        { component: 'bmc', metric_type: 'airflow', sensor: 'SystemAirFlow', value: 1913 },
      ],
      bmc_temperature_status: [
        { component: 'bmc', metric_type: 'temperature_status', sensor: 'Inlet Temp', value: 0.5 },
      ],
    });
  });

  it('reports intrusion only for a state it recognises, never a guessed 0', () => {
    const intrusion = chassisStatusTasks(dell).find((task) => task.measurements.includes('chassis_intrusion'));
    expect(intrusion?.url).toBe('/redfish/v1/Chassis/System.Embedded.1');
    expect(intrusion?.parse({ PhysicalSecurity: { IntrusionSensor: 'HardwareIntrusion' } })).toEqual({
      chassis_intrusion: [{ value: 1 }],
    });
    expect(intrusion?.parse({})).toEqual({});
  });

  // identity lands on the main fru, so these series keep the labels `fru print` gave them
  it('maps system and chassis identity onto the main fru fields', () => {
    const [system, chassis] = inventoryTasks(dell);
    expect(system?.url).toBe('/redfish/v1/Systems/1');
    expect(
      system
        ?.parse({ Manufacturer: 'Dell Inc.', Model: 'R760xa', PartNumber: '08FFC2', SerialNumber: 'MX1', AssetTag: '' })
        .bmc_fru?.map((p) => [p.device, p.fru_id, p.field, p.value]),
    ).toEqual([
      ['Builtin FRU Device', '0', 'Product Manufacturer', 'Dell Inc.'],
      ['Builtin FRU Device', '0', 'Product Name', 'R760xa'],
      ['Builtin FRU Device', '0', 'Product Part Number', '08FFC2'],
      ['Builtin FRU Device', '0', 'Product Serial', 'MX1'],
    ]);
    expect(chassis?.url).toBe('/redfish/v1/Chassis/System.Embedded.1');
    expect(chassis?.parse({ SerialNumber: 'CH1' }).bmc_fru).toEqual([
      expect.objectContaining({ fru_id: '0', field: 'Chassis Serial', value: 'CH1' }),
    ]);
  });
});
