import { describe, expect, it } from 'vitest';

import {
  chassisExtraPoints,
  fruPoints,
  IPMI_CHASSIS_MEASUREMENTS,
  IPMI_GAP_FILL_MEASUREMENTS,
  IPMI_INVENTORY_MEASUREMENTS,
  ipmiSensorPoints,
  REDFISH_OWNED,
  type IpmiMeasurement,
} from '../ipmi-sensors';
import type { MeasurementPoints } from '../scrape-plan.service';

const B300_SENSOR_LIST = [
  'CPU1 Temp,47.000,degrees C,ok,na,5.000,na,na,102.000,na',
  'System Temp,18.000,degrees C,ok,na,5.000,na,na,85.000,na',
  'Inlet Temp,17.000,degrees C,ok,na,5.000,na,na,42.000,na',
  'Fan 1-5 RPM,3100.000,RPM,ok,na,500.000,na,na,na,na',
  'MB 12V,12.579,Volts,ok,10.731,10.731,na,na,13.824,13.824',
  'VBAT,0x4,discrete,0x04ff,na,na,na,na,na,na',
  'PS1 Status,0x1,discrete,0x0100,na,na,na,na,na,na',
  'NVMe_SSDB Temp,na,,na,na,na,na,na,na,na',
  'HGX GPU Temp,34.000,degrees C,ok,5.000,5.000,10.000,85.000,87.000,89.000',
  'HGX NVLink Temp,67.000,degrees C,nc,5.000,5.000,10.000,65.000,87.000,89.000',
  'GPU2 Temp,40.000,degrees C,ok,na,5.000,na,na,87.000,na',
].join('\n');

const B300_CHASSIS_STATUS = `System Power         : on
Power Overload       : false
Main Power Fault     : false
Last Power Event     :
Chassis Intrusion    : inactive
Cooling/Fan Fault    : false`;

const B300_FRU = `FRU Device Description : Builtin FRU Device (ID 0)
 Chassis Type          : Other
 Chassis Serial        : C8070MO34A00458
 Chassis Area Checksum : OK
 Board Mfg             : Supermicro
 Product Part Number   : SYS-822GS-NB3RT-01-G2

FRU Device Description : UBB_FRU0 (ID 10)
 Product Name          : NVIDIA HGX B300 NVL8, CX8, AC
 Product Extra         : 00000000000000000000`;

describe('ipmiSensorPoints classifies sensor list rows the way the exporter named them', () => {
  const points = ipmiSensorPoints(B300_SENSOR_LIST);

  it('routes temperatures by zone, first match wins', () => {
    expect(points.bmc_system_temperature_celsius).toEqual([
      { component: 'bmc', metric_type: 'temperature', zone: 'system', sensor: 'System Temp', value: 18 },
    ]);
    expect(points.bmc_gpu_temperature_celsius).toEqual([
      expect.objectContaining({ zone: 'gpu', sensor: 'HGX GPU Temp', value: 34 }),
    ]);
    expect(points.bmc_temperature_celsius?.map((p) => p.sensor)).toEqual(['CPU1 Temp', 'HGX NVLink Temp']);
    expect(points.bmc_fan_speed_rpm).toEqual([
      { component: 'bmc', metric_type: 'fan', sensor: 'Fan 1-5 RPM', value: 3100 },
    ]);
  });

  it('leaves readings redfish already ships to redfish instead of falling through to a later rule', () => {
    expect(points.bmc_inlet_temperature_celsius).toBeUndefined();
    expect(points.bmc_voltage_volts).toBeUndefined();
    expect(points.gpu_temperature_celsius).toBeUndefined();
    expect(points.bmc_temperature_celsius?.map((p) => p.sensor)).not.toContain('Inlet Temp');
    expect(points.bmc_temperature_celsius?.map((p) => p.sensor)).not.toContain('GPU2 Temp');
  });

  it('keeps exactly the redfish-owned readings the caller says redfish does not supply', () => {
    const all = ipmiSensorPoints(B300_SENSOR_LIST, REDFISH_OWNED);
    expect(all.bmc_inlet_temperature_celsius?.map((p) => p.sensor)).toEqual(['Inlet Temp']);
    expect(all.bmc_voltage_volts?.map((p) => p.sensor)).toContain('MB 12V');
    expect(all.gpu_temperature_celsius?.map((p) => p.sensor)).toContain('GPU2 Temp');

    const inletOnly = ipmiSensorPoints(B300_SENSOR_LIST, new Set(['bmc_inlet_temperature_celsius']));
    expect(inletOnly.bmc_inlet_temperature_celsius?.map((p) => p.sensor)).toEqual(['Inlet Temp']);
    expect(inletOnly.bmc_voltage_volts).toBeUndefined();
  });

  it('declares a parser block for every reading ipmi can fill in for redfish, tagged with the labels it emits', () => {
    expect(IPMI_GAP_FILL_MEASUREMENTS.map((m) => m.name).sort()).toEqual([...REDFISH_OWNED].sort());
    expect(IPMI_GAP_FILL_MEASUREMENTS.find((m) => m.name === 'bmc_voltage_volts')?.tags).toEqual(['sensor']);
    expect(IPMI_GAP_FILL_MEASUREMENTS.find((m) => m.name === 'bmc_inlet_temperature_celsius')?.tags).toEqual([
      'component',
      'metric_type',
      'zone',
      'sensor',
    ]);
  });

  it('still ships the ipmi status of a reading redfish owns', () => {
    expect(points.bmc_temperature_status).toContainEqual({
      component: 'bmc',
      metric_type: 'temperature_status',
      sensor: 'Inlet',
      value: 1,
    });
    expect(points.bmc_sensor_status).toContainEqual({
      component: 'bmc',
      metric_type: 'status',
      sensor: 'MB 12V',
      value: 1,
    });
  });

  it('scores a non-critical threshold as a warning, not healthy', () => {
    expect(points.bmc_temperature_status).toContainEqual(expect.objectContaining({ sensor: 'HGX NVLink', value: 0.5 }));
  });

  it('emits nothing for discrete or unread sensors', () => {
    const sensors = Object.values(points).flatMap((list) => list.map((p) => p.sensor));
    expect(sensors).not.toContain('VBAT');
    expect(sensors).not.toContain('PS1 Status');
    expect(sensors).not.toContain('NVMe_SSDB Temp');
    expect(sensors).not.toContain('NVMe_SSDB');
  });

  it('marks the sensor collector alive only when the list parsed', () => {
    expect(points.bmc_collector_status).toEqual([{ component: 'bmc', metric_type: 'collector', value: 1 }]);
    expect(ipmiSensorPoints('Error: unable to establish session')).toEqual({});
  });
});

describe('ipmiSensorPoints repeated sensor names', () => {
  it('numbers repeats so each socket keeps its own series', () => {
    const points = ipmiSensorPoints(
      ['Temp,43.000,degrees C,ok,na,3.000,na,na,98.000,na', 'Temp,44.000,degrees C,ok,na,3.000,na,na,98.000,na'].join(
        '\n',
      ),
    );
    expect(points.bmc_temperature_celsius).toEqual([
      { component: 'bmc', metric_type: 'temperature', sensor: 'Temp', value: 43 },
      { component: 'bmc', metric_type: 'temperature', sensor: 'Temp #2', value: 44 },
    ]);
    expect(points.bmc_sensor_status?.map((p) => p.sensor)).toEqual(['Temp', 'Temp #2']);
  });
});

describe('chassisExtraPoints', () => {
  it('reports power state as info and ships no last power event', () => {
    const points = chassisExtraPoints(B300_CHASSIS_STATUS);
    expect(points.bmc_chassis_power_status).toEqual([{ component: 'bmc', metric_type: 'power', value: 'on', info: 1 }]);
    expect(points.last_power_event).toBeUndefined();
    expect(points.bmc_collector_status).toEqual([
      { component: 'bmc', metric_type: 'collector', collector: 'Chassis Status', value: 1 },
    ]);
  });

  it('ships no series for a recorded last power event', () => {
    expect(chassisExtraPoints('Last Power Event     : command').last_power_event).toBeUndefined();
  });
});

describe('fruPoints', () => {
  it('ships the identity fields the exporter kept, keyed by device and fru id', () => {
    const points = fruPoints(B300_FRU);
    expect(points.bmc_fru?.map((p) => [p.device, p.fru_id, p.field, p.value])).toEqual([
      ['Builtin FRU Device', '0', 'Chassis Serial', 'C8070MO34A00458'],
      ['Builtin FRU Device', '0', 'Board Mfg', 'Supermicro'],
      ['Builtin FRU Device', '0', 'Product Part Number', 'SYS-822GS-NB3RT-01-G2'],
      ['UBB_FRU0', '10', 'Product Name', 'NVIDIA HGX B300 NVL8, CX8, AC'],
    ]);
  });

  it('trims the padding some bmcs put after a value', () => {
    const points = fruPoints(
      'FRU Device Description : Builtin FRU Device (ID 0)\n Product Name          : ThinkSystem SR680a V3           ',
    );
    expect(points.bmc_fru?.[0]?.value).toBe('ThinkSystem SR680a V3');
  });
});

describe('ipmiSensorPoints simulator sensor list', () => {
  it('fills system temperature and cpu utilization from the sim SDR names', () => {
    const points = ipmiSensorPoints(
      [
        'System Temp,32.000,degrees C,ok,na,na,na,na,na,na',
        'CPU Utilization,17.000,percent,ok,na,na,na,na,na,na',
      ].join('\n'),
    );

    expect(points.bmc_system_temperature_celsius).toEqual([
      { component: 'bmc', metric_type: 'temperature', zone: 'system', sensor: 'System Temp', value: 32 },
    ]);
    expect(points.bmc_utilization_percent).toEqual([
      { component: 'bmc', metric_type: 'utilization', sensor: 'CPU Utilization', value: 17 },
    ]);
  });
});

describe('ipmiSensorPoints percent readings', () => {
  // the exporter clamped these to 0..100 and read a value above 1000 as hundredths of a percent
  it('scales and clamps utilization the way the exporter did', () => {
    const points = ipmiSensorPoints(
      ['CPU Utilization,45.000', 'IO Usage,15000.000', 'MEM Usage,150.000']
        .map((row) => `${row},percent,ok,na,na,na,na,na,na`)
        .join('\n'),
    );

    expect(points.bmc_utilization_percent?.map((p) => [p.sensor, p.value])).toEqual([
      ['CPU Utilization', 45],
      ['IO Usage', 1.5],
      ['MEM Usage', 100],
    ]);
  });
});

describe('ipmi measurement catalogs', () => {
  const catalogs: Array<[string, readonly IpmiMeasurement[], MeasurementPoints]> = [
    ['sensor list', IPMI_CHASSIS_MEASUREMENTS, ipmiSensorPoints(B300_SENSOR_LIST)],
    ['chassis status', IPMI_CHASSIS_MEASUREMENTS, chassisExtraPoints(B300_CHASSIS_STATUS)],
    ['fru print', IPMI_INVENTORY_MEASUREMENTS, fruPoints(B300_FRU)],
  ];

  it.each(catalogs)('declares every %s point the renderer must turn into a series', (_label, catalog, points) => {
    expect(Object.keys(points).length).toBeGreaterThan(0);
    for (const [name, list] of Object.entries(points)) {
      const entry = catalog.find((m) => m.name === name);
      expect(entry, name).toBeDefined();
      for (const point of list) {
        expect(point, name).toHaveProperty(entry?.field ?? 'value');
        const labels = Object.keys(point).filter((key) => key !== entry?.field);
        expect(entry?.tags, name).toEqual(expect.arrayContaining(labels));
      }
    }
  });

  it('declares no inventory series that the fru parser never emits', () => {
    const emitted = new Set(Object.keys(fruPoints(B300_FRU)));
    expect(IPMI_INVENTORY_MEASUREMENTS.map((m) => m.name).filter((name) => !emitted.has(name))).toEqual([]);
  });
});
