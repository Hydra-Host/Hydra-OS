import { Logger } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import { CHASSIS_STATUS_MEASUREMENTS, KIND_CDU, KIND_SERVER } from '@repo/monitoring-common';

import { EmptyDeviceVendorHints, defaultVendorHints } from '../../common/device-vendor-hints';
import {
  IPMI_CHASSIS_MEASUREMENTS,
  IPMI_GAP_FILL_MEASUREMENTS,
  IPMI_INVENTORY_MEASUREMENTS,
} from '../../common/ipmi-sensors';
import { extractPoints } from '../../common/scrape-plan.service';
import { DeviceSensorsService } from '../device-sensors.service';
import type {
  DeviceVendorHints,
  IpmiReader,
  MeasurementPoints,
  RedfishProbeClient,
  ScrapeGroup,
  ScrapePlanDeps,
  SensorProbe,
} from '../device-sensors.types';

function probeSpec(url: string): SensorProbe {
  return { url, extracts: [], tags: {} };
}

function makeScrapePlan(opts: {
  probes?: SensorProbe[];
  grouped?: Partial<Record<ScrapeGroup, SensorProbe[]>>;
  allMeasurements?: string[];
  pointsByUrl?: Record<string, MeasurementPoints>;
}): ScrapePlanDeps {
  return {
    allMeasurements: opts.allMeasurements ?? [],
    buildScrapePlan: () => opts.probes ?? [],
    buildGroupedScrapePlan: () => ({ sensors: [], health: [], inventory: [], ...opts.grouped }),
    extractPoints: (_body, probe) => opts.pointsByUrl?.[probe.url] ?? {},
  };
}

function makeProbe(get?: RedfishProbeClient['get']): RedfishProbeClient {
  return {
    authRejected: false,
    resetAuth: vi.fn(),
    get: get ?? vi.fn(async () => ({})),
  };
}

const hints = new EmptyDeviceVendorHints();

function vendor(name: string): DeviceVendorHints {
  return { get: async () => ({ ...defaultVendorHints(), vendor: name }) };
}

describe('DeviceSensorsService', () => {
  it('merges points from every probe into the measurement document', async () => {
    const svc = new DeviceSensorsService(
      hints,
      makeProbe(),
      makeScrapePlan({
        probes: [probeSpec('/a'), probeSpec('/b')],
        allMeasurements: ['temp', 'watts'],
        pointsByUrl: {
          '/a': { temp: [{ sensor: 'cpu', value: 40 }] },
          '/b': { watts: [{ sensor: 'psu', value: 100 }] },
        },
      }),
    );

    const { points } = await svc.collect('dev1', KIND_SERVER, 'all');

    expect(points.temp).toEqual([{ sensor: 'cpu', value: 40 }]);
    expect(points.watts).toEqual([{ sensor: 'psu', value: 100 }]);
  });

  it('keeps a healthy probe when a sibling probe throws', async () => {
    const svc = new DeviceSensorsService(
      hints,
      makeProbe(
        vi.fn(async (_bmcIp, path) => {
          if (path === '/bad') throw new Error('boom');
          return {};
        }),
      ),
      makeScrapePlan({
        probes: [probeSpec('/good'), probeSpec('/bad')],
        allMeasurements: ['temp'],
        pointsByUrl: { '/good': { temp: [{ sensor: 'cpu', value: 40 }] } },
      }),
    );

    const { points } = await svc.collect('dev1', KIND_SERVER, 'all');

    expect(points.temp).toEqual([{ sensor: 'cpu', value: 40 }]);
  });

  it('tells the probe client which request is the simulator thermal read, and only that one', async () => {
    const get = vi.fn(async () => ({}));
    const svc = new DeviceSensorsService(
      hints,
      makeProbe(get),
      makeScrapePlan({ probes: [{ ...probeSpec('/thermal'), simThermal: true }, probeSpec('/other')] }),
    );

    await svc.collect('dev1', KIND_SERVER, 'all');

    const simThermalByPath = Object.fromEntries(
      get.mock.calls.map(([, path, options]: unknown[]) => [path, (options as { simThermal?: boolean }).simThermal]),
    );
    expect(simThermalByPath).toMatchObject({ '/thermal': true, '/other': false });
  });

  it('reads every page of a paged collection, keeping the expand that ami drops from its next link', async () => {
    const pages: Record<string, Record<string, unknown>> = {
      '/Sensors?$expand=.($levels=1)': { Members: [{ Id: 'a' }], 'Members@odata.nextLink': '/Sensors?$skip=1' },
      '/Sensors?$skip=1&$expand=.($levels=1)': { Members: [{ Id: 'b' }], 'Members@odata.nextLink': '/Sensors?$skip=2' },
      '/Sensors?$skip=2&$expand=.($levels=1)': { Members: [{ Id: 'c' }] },
    };
    const svc = new DeviceSensorsService(hints, makeProbe(vi.fn(async (_bmcIp, path) => pages[path] ?? null)), {
      ...makeScrapePlan({ probes: [probeSpec('/Sensors?$expand=.($levels=1)')], allMeasurements: ['members'] }),
      extractPoints: (body) => ({
        members: [{ value: Array.isArray(body['Members']) ? body['Members'].length : 0 }],
      }),
    });

    const { points } = await svc.collect('dev1', KIND_SERVER, 'all');

    expect(points.members).toEqual([{ value: 3 }]);
  });

  it('derives bmc_chassis_power_watts from the PSU readings when the chassis total is missing', async () => {
    const svc = new DeviceSensorsService(
      hints,
      makeProbe(),
      makeScrapePlan({
        probes: [probeSpec('/psu')],
        allMeasurements: ['sensor_psu_watts', 'bmc_chassis_power_watts'],
        pointsByUrl: {
          '/psu': {
            sensor_psu_watts: [
              { sensor: 'PS1', value: 60 },
              { sensor: 'PS2', value: 40 },
            ],
          },
        },
      }),
    );

    const { points } = await svc.collect('dev1', KIND_SERVER, 'all');

    expect(points.bmc_chassis_power_watts).toEqual([{ value: 100 }]);
  });

  it('resets auth before collecting and surfaces the probe auth-rejection afterward', async () => {
    const probe: RedfishProbeClient = {
      authRejected: false,
      resetAuth: vi.fn(),
      get: vi.fn(async () => {
        probe.authRejected = true;
        return {};
      }),
    };
    const svc = new DeviceSensorsService(hints, probe, makeScrapePlan({ probes: [probeSpec('/x')] }));

    const { authRejected } = await svc.collect('dev1', KIND_SERVER, 'all');

    expect(probe.resetAuth).toHaveBeenCalled();
    expect(authRejected).toBe(true);
  });

  it('takes power state and intrusion from redfish over ipmi, keeping chassis status only for the flags redfish lacks', async () => {
    const reader: IpmiReader = {
      read: vi.fn(async (_id: string, command: readonly string[]) =>
        command[0] === 'chassis'
          ? 'System Power         : off\nChassis Intrusion    : active\nPower Interlock      : inactive\n'
          : null,
      ),
    };
    const probe = makeProbe(
      vi.fn(async (_ip: string, path: string) =>
        path === '/redfish/v1/Systems/1'
          ? { PowerState: 'On' }
          : path === '/redfish/v1/Chassis/1'
            ? { PhysicalSecurity: { IntrusionSensor: 'Normal' } }
            : null,
      ),
    );
    const svc = new DeviceSensorsService(vendor('supermicro'), probe, makeScrapePlan({}), { ipmi: reader });

    const { points: doc } = await svc.collect('dev1', KIND_SERVER, 'chassis_status');

    expect(doc.bmc_chassis_power_status).toEqual([expect.objectContaining({ value: 'on' })]);
    expect(doc.chassis_intrusion).toEqual([{ value: 0 }]);
    expect(doc.power_interlock).toEqual([{ value: 0 }]);
    expect(Object.keys(doc)).toEqual(expect.arrayContaining([...CHASSIS_STATUS_MEASUREMENTS]));
  });

  it('still walks the sdr on a vendor with redfish sensors, keeping only the readings redfish does not supply', async () => {
    const reader: IpmiReader = {
      read: vi.fn(async (_id: string, command: readonly string[]) =>
        command[0] === 'sensor'
          ? 'PS1 Current,2.400,Amps,ok,na,na,na,na,na,na\nDIMM A1 Temp,41.000,degrees C,ok,na,na,na,na,na,na'
          : null,
      ),
    };
    const probe = makeProbe(
      vi.fn(async (_ip: string, path: string) =>
        path.includes('/Sensors')
          ? { Members: [{ Name: 'PS1 Current 1', ReadingType: 'Current', ReadingUnits: 'A', Reading: 2.2 }] }
          : null,
      ),
    );
    const svc = new DeviceSensorsService(vendor('dell'), probe, makeScrapePlan({}), { ipmi: reader });

    const { points: doc } = await svc.collect('dev1', KIND_SERVER, 'chassis_status');

    expect(reader.read).toHaveBeenCalledWith('dev1', ['sensor', 'list'], true);
    expect(doc.bmc_current_amps).toEqual([expect.objectContaining({ sensor: 'PS1 Current 1', value: 2.2 })]);
    expect(doc.bmc_temperature_celsius).toEqual([expect.objectContaining({ sensor: 'DIMM A1 Temp', value: 41 })]);
  });

  it('sends no IPMI command when the zone switched IPMI off, so the BMC carries only Redfish load', async () => {
    const reader: IpmiReader = { read: vi.fn(async () => null) };
    const probe = makeProbe();
    const svc = new DeviceSensorsService(
      hints,
      probe,
      makeScrapePlan({ grouped: { inventory: [probeSpec('/inv')] } }),
      { ipmi: reader, sourceDisabled: (source) => source === 'ipmi' },
    );

    await svc.collect('dev1', KIND_SERVER, 'chassis_status');
    await svc.collect('dev1', KIND_SERVER, 'inventory');

    expect(reader.read).not.toHaveBeenCalled();
    expect(probe.get).toHaveBeenCalled();
  });

  it('still runs every ipmi command on the default all group when the zone switched Redfish off', async () => {
    const reader: IpmiReader = { read: vi.fn(async () => null) };
    const probe = makeProbe();
    const vendorHints = { get: vi.fn(async (deviceId: string) => hints.get(deviceId)) };
    const svc = new DeviceSensorsService(vendorHints, probe, makeScrapePlan({ probes: [probeSpec('/a')] }), {
      ipmi: reader,
      sourceDisabled: (source) => source === 'redfish',
    });

    const { points } = await svc.collect('dev1', KIND_SERVER, 'all');

    expect(vendorHints.get).not.toHaveBeenCalled();
    expect(probe.get).not.toHaveBeenCalled();
    expect(vi.mocked(reader.read).mock.calls.map(([, command]) => command[0])).toEqual(['chassis', 'sensor', 'fru']);
    expect(Object.keys(points).sort()).toEqual(
      [
        ...new Set([
          ...CHASSIS_STATUS_MEASUREMENTS,
          ...[...IPMI_CHASSIS_MEASUREMENTS, ...IPMI_GAP_FILL_MEASUREMENTS, ...IPMI_INVENTORY_MEASUREMENTS].map(
            (m) => m.name,
          ),
        ]),
      ].sort(),
    );
  });

  describe('ipmi gap-fill of the readings redfish owns', () => {
    const INLET = { component: 'bmc', metric_type: 'temperature', zone: 'inlet', sensor: 'Inlet Temp', value: 17 };
    const reader: IpmiReader = {
      read: vi.fn(async (_id: string, command: readonly string[]) =>
        command[0] === 'sensor' ? 'Inlet Temp,17.000,degrees C,ok,na,5.000,na,na,42.000,na\n' : null,
      ),
    };
    const service = (opts: { redfishOff?: boolean; redfishInlet?: boolean }) =>
      new DeviceSensorsService(
        hints,
        makeProbe(),
        makeScrapePlan({
          grouped: { sensors: [probeSpec('/thermal')] },
          pointsByUrl: opts.redfishInlet
            ? { '/thermal': { bmc_inlet_temperature_celsius: [{ sensor: 'Inlet', value: 16 }] } }
            : {},
        }),
        { ipmi: reader, sourceDisabled: (source) => opts.redfishOff === true && source === 'redfish' },
      );
    const inletFromChassisScrape = async (svc: DeviceSensorsService) =>
      (await svc.collect('dev1', KIND_SERVER, 'chassis_status')).points.bmc_inlet_temperature_celsius;

    it('fills at once in a zone with Redfish off, where ipmi is the only source', async () => {
      expect(await inletFromChassisScrape(service({ redfishOff: true }))).toEqual([INLET]);
    });

    it('fills only after Redfish left the reading out of three sensors scrapes in a row, so one slow scrape does not rename the series', async () => {
      const svc = service({});
      expect(await inletFromChassisScrape(svc)).toEqual([]);

      await svc.collect('dev1', KIND_SERVER, 'sensors');
      await svc.collect('dev1', KIND_SERVER, 'sensors');
      expect(await inletFromChassisScrape(svc)).toEqual([]);

      await svc.collect('dev1', KIND_SERVER, 'sensors');
      expect(await inletFromChassisScrape(svc)).toEqual([INLET]);
    });

    it('forgets the miss counts while Redfish is off, so the first scrape after it is switched back on does not fill alongside it', async () => {
      let redfishOff = false;
      const svc = new DeviceSensorsService(
        hints,
        makeProbe(),
        makeScrapePlan({ grouped: { sensors: [probeSpec('/thermal')] } }),
        { ipmi: reader, sourceDisabled: (source) => redfishOff && source === 'redfish' },
      );
      for (let i = 0; i < 3; i++) await svc.collect('dev1', KIND_SERVER, 'sensors');
      expect(await inletFromChassisScrape(svc)).toEqual([INLET]);

      redfishOff = true;
      await svc.collect('dev1', KIND_SERVER, 'chassis_status');
      redfishOff = false;

      expect(await inletFromChassisScrape(svc)).toEqual([]);
    });

    it('logs once when the fill starts and once when it stops, across a zone switching Redfish off and back on', async () => {
      const debug = vi.spyOn(Logger.prototype, 'debug').mockImplementation(() => undefined);
      let redfishOff = true;
      const svc = new DeviceSensorsService(hints, makeProbe(), makeScrapePlan({}), {
        ipmi: reader,
        sourceDisabled: (source) => redfishOff && source === 'redfish',
      });
      const fillLogs = () =>
        debug.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('ipmi fill'));

      await svc.collect('dev1', KIND_SERVER, 'chassis_status');
      await svc.collect('dev1', KIND_SERVER, 'chassis_status');
      expect(fillLogs()).toHaveLength(1);
      expect(fillLogs()[0]).toContain('engaged=[bmc_inlet_temperature_celsius');

      redfishOff = false;
      await svc.collect('dev1', KIND_SERVER, 'chassis_status');
      expect(fillLogs()).toHaveLength(2);
      expect(fillLogs()[1]).toContain('released=[bmc_inlet_temperature_celsius');
      debug.mockRestore();
    });

    it('never fills a reading Redfish keeps supplying, and stops filling once Redfish supplies it again', async () => {
      const supplied = service({ redfishInlet: true });
      for (let i = 0; i < 5; i++) await supplied.collect('dev1', KIND_SERVER, 'sensors');
      expect(await inletFromChassisScrape(supplied)).toEqual([]);

      let redfishInlet = false;
      const recovering = new DeviceSensorsService(
        hints,
        makeProbe(),
        {
          ...makeScrapePlan({ grouped: { sensors: [probeSpec('/thermal')] } }),
          extractPoints: () =>
            redfishInlet ? { bmc_inlet_temperature_celsius: [{ sensor: 'Inlet', value: 16 }] } : {},
        },
        { ipmi: reader },
      );
      for (let i = 0; i < 3; i++) await recovering.collect('dev1', KIND_SERVER, 'sensors');
      expect(await inletFromChassisScrape(recovering)).toEqual([INLET]);

      redfishInlet = true;
      await recovering.collect('dev1', KIND_SERVER, 'sensors');
      expect(await inletFromChassisScrape(recovering)).toEqual([]);
    });
  });

  it('warns about an empty collection only when something was asked for', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const svc = new DeviceSensorsService(hints, makeProbe(), makeScrapePlan({}), {
      ipmi: { read: vi.fn(async () => null) },
      sourceDisabled: (source) => source === 'redfish',
    });

    await svc.collect('cdu1', KIND_CDU, 'sensors');
    expect(warn).not.toHaveBeenCalled();

    await svc.collect('dev1', KIND_SERVER, 'all');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no sensor readings collected from 3 probes'));
    warn.mockRestore();
  });

  it('sends no Redfish request, vendor hints included, when the zone switched Redfish off', async () => {
    const reader: IpmiReader = { read: vi.fn(async () => null) };
    const probe = makeProbe();
    const vendorHints = { get: vi.fn(async (deviceId: string) => hints.get(deviceId)) };
    const svc = new DeviceSensorsService(
      vendorHints,
      probe,
      makeScrapePlan({ grouped: { inventory: [probeSpec('/inv')] } }),
      { ipmi: reader, sourceDisabled: (source) => source === 'redfish' },
    );

    await svc.collect('dev1', KIND_SERVER, 'inventory');
    await svc.collect('cdu1', KIND_CDU, 'sensors');

    expect(vendorHints.get).not.toHaveBeenCalled();
    expect(probe.get).not.toHaveBeenCalled();
    expect(reader.read).toHaveBeenCalledWith('dev1', ['fru', 'print'], false);
  });

  it('takes fru identity from redfish and only the fields redfish lacks from fru print', async () => {
    const reader: IpmiReader = {
      read: vi.fn(async (_id: string, command: readonly string[]) =>
        command[0] === 'fru'
          ? 'FRU Device Description : Builtin FRU Device (ID 0)\n Product Serial        : IPMI-SERIAL\n Board Serial          : B456\n'
          : null,
      ),
    };
    const probe = makeProbe(
      vi.fn(async (_ip: string, path: string) =>
        path === '/redfish/v1/Systems/1' ? { Manufacturer: 'Supermicro', SerialNumber: 'S123' } : null,
      ),
    );
    const svc = new DeviceSensorsService(vendor('supermicro'), probe, makeScrapePlan({}), { ipmi: reader });

    const { points: doc } = await svc.collect('dev1', KIND_SERVER, 'inventory');

    expect(doc.bmc_fru?.map((point) => [point.field, point.value])).toEqual([
      ['Product Manufacturer', 'Supermicro'],
      ['Product Serial', 'S123'],
      ['Board Serial', 'B456'],
    ]);
  });

  it('collects nothing for a CDU when the group excludes sensors', async () => {
    const probe = makeProbe();
    const svc = new DeviceSensorsService(hints, probe, makeScrapePlan({}));

    const { points: doc } = await svc.collect('cdu1', KIND_CDU, 'health');

    expect(probe.get).not.toHaveBeenCalled();
    expect(doc).toEqual({});
  });

  it('reads cdu cooling capacity off the cooling unit itself, where supermicro cdus publish it', async () => {
    const root = { CoolingCapacityWatts: 100, Status: { State: 'Enabled', Health: 'OK', HealthRollup: 'OK' } };
    const probe = makeProbe(
      vi.fn(async (_ip: string, url: string) => (url === '/redfish/v1/ThermalEquipment/CDUs/1' ? root : {})),
    );
    const svc = new DeviceSensorsService(hints, probe, { ...makeScrapePlan({}), extractPoints });

    const { points } = await svc.collect('cdu1', KIND_CDU, 'sensors');

    expect(points.cdu_cooling_capacity_watts).toEqual([expect.objectContaining({ value: 100 })]);
  });

  it('polls cdu leak detectors, pumps, reservoirs and psus on the fast tier only', async () => {
    const probe = makeProbe();
    const svc = new DeviceSensorsService(hints, probe, makeScrapePlan({}));
    const urlsFor = async (group: 'chassis_status' | 'sensors'): Promise<string[]> => {
      vi.mocked(probe.get).mockClear();
      await svc.collect('cdu1', KIND_CDU, group);
      return vi.mocked(probe.get).mock.calls.map(([, url]) => url);
    };

    const fast = await urlsFor('chassis_status');
    const slow = await urlsFor('sensors');

    expect(fast.some((url) => url.includes('/LeakDetection/LeakDetectors'))).toBe(true);
    expect(fast.some((url) => url.includes('/Pumps'))).toBe(true);
    expect(fast.some((url) => url.includes('/Reservoirs'))).toBe(true);
    expect(fast.some((url) => url.includes('/PowerSupplies'))).toBe(true);
    expect(fast.some((url) => url.includes('/EnvironmentMetrics'))).toBe(false);
    expect(slow.some((url) => url.includes('/EnvironmentMetrics'))).toBe(true);
    expect(slow.some((url) => url.includes('/LeakDetection/LeakDetectors'))).toBe(false);
  });

  it('drops a probe that exceeds the timeout without failing the collection', async () => {
    const svc = new DeviceSensorsService(
      hints,
      makeProbe(vi.fn(() => new Promise<Record<string, unknown> | null>(() => {}))),
      makeScrapePlan({ probes: [probeSpec('/slow')], allMeasurements: ['temp'] }),
      { probeTimeoutSeconds: () => 0.01 },
    );

    const { points } = await svc.collect('dev1', KIND_SERVER, 'all');

    expect(points.temp).toEqual([]);
  });
});

describe('DeviceSensorsService tier enforcement', () => {
  for (const tier of ['unauthorized', 'suspended'] as const) {
    it(`skips the BMC probes and reports auth-rejection when ${tier}`, async () => {
      const probe = makeProbe();
      const svc = new DeviceSensorsService(hints, probe, makeScrapePlan({ probes: [probeSpec('/x')] }), {
        tierOf: () => tier,
      });

      const { points, authRejected } = await svc.collect('dev1', KIND_SERVER, 'sensors');

      expect(probe.get).not.toHaveBeenCalled();
      expect(points).toEqual({});
      expect(authRejected).toBe(true);
    });
  }

  it('throttles a degraded device to one collect per 3x the group interval', async () => {
    let now = 0;
    const probe = makeProbe();
    const svc = new DeviceSensorsService(hints, probe, makeScrapePlan({ grouped: { sensors: [probeSpec('/x')] } }), {
      tierOf: () => 'degraded',
      groupIntervalSeconds: () => ({ sensors: 300 }),
      now: () => now,
    });

    await svc.collect('dev1', KIND_SERVER, 'sensors');
    expect(probe.get).toHaveBeenCalledTimes(1);

    now = 899;
    await svc.collect('dev1', KIND_SERVER, 'sensors');
    expect(probe.get).toHaveBeenCalledTimes(1);

    now = 900;
    await svc.collect('dev1', KIND_SERVER, 'sensors');
    expect(probe.get).toHaveBeenCalledTimes(2);
  });

  it('throttles each group independently', async () => {
    const now = 0;
    const probe = makeProbe();
    const svc = new DeviceSensorsService(
      hints,
      probe,
      makeScrapePlan({ grouped: { sensors: [probeSpec('/x')], health: [probeSpec('/y')] } }),
      { tierOf: () => 'degraded', groupIntervalSeconds: () => ({ sensors: 300, health: 600 }), now: () => now },
    );

    await svc.collect('dev1', KIND_SERVER, 'sensors');
    await svc.collect('dev1', KIND_SERVER, 'health');
    expect(probe.get).toHaveBeenCalledTimes(2);
  });
});
