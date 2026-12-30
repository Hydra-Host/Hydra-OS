import type { ZoneTelegrafConfig } from '@repo/monitoring-common';
import { describe, expect, it } from 'vitest';

import { TargetRegistry } from '../target-registry';
import { TargetsController } from '../targets.controller';
import { withZoneConfig, withZoneIntervalSeconds } from '../telegraf-config';
import type { TelegrafConfigCheck } from '../telegraf-config-check';
import { renderOwnedDevicesConf, type OwnedDevice, type RenderConfig } from '../telegraf-config-renderer.service';

const BASE: RenderConfig = {
  zctrl_api_url: 'http://zctrl:8080',
  sensors_base_url: 'http://manager:18090',
  timeout: '10s',
  scrape_timeout: '90s',
  ping_count: 3,
  intervals: {
    icmp: '60s',
    chassis_status: '120s',
    sensors: '300s',
    health: '600s',
    inventory: '3600s',
    pdu_snmp: '300s',
    cdu: '60s',
  },
};

const EMPTY_ZONE: ZoneTelegrafConfig = {
  intervalsSeconds: {
    icmp: null,
    chassis_status: null,
    sensors: null,
    health: null,
    inventory: null,
    pdu_snmp: null,
    cdu: null,
  },
  scrapeTimeoutSeconds: null,
  snmpTimeoutSeconds: null,
  pingCount: null,
  addendum: null,
  pausedDeviceIds: [],
};

const SERVER: OwnedDevice = {
  device_id: 'srv-1',
  internal_name: 'srv-1',
  kind: 'server',
  bmc_ip: '10.0.0.5',
  address_families: ['ipmi'],
  icmp_addresses: { ipmi: '10.0.0.5' },
};

const TELEGRAF_ACCEPTS: Pick<TelegrafConfigCheck, 'check'> = { check: async () => null };

async function snapshot(
  zone_config: unknown,
  devices: OwnedDevice[] = [SERVER],
  configCheck: Pick<TelegrafConfigCheck, 'check'> = TELEGRAF_ACCEPTS,
): Promise<TargetRegistry> {
  const registry = new TargetRegistry();
  await new TargetsController(registry, configCheck as TelegrafConfigCheck).snapshot({ devices, zone_config });
  return registry;
}

describe('zone config from the zone controller snapshot', () => {
  it('applies settings alongside the targets', async () => {
    const registry = await snapshot({ ...EMPTY_ZONE, pingCount: 5 });
    expect(registry.list()).toHaveLength(1);
    expect(registry.zoneConfig()?.config.pingCount).toBe(5);
  });

  it('still replaces targets when the zone config is malformed, keeping defaults', async () => {
    const registry = await snapshot({ intervalsSeconds: 'nope' });
    expect(registry.isPrimed()).toBe(true);
    expect(registry.zoneConfig()).toBeNull();
  });

  it('keeps the last applied settings when a snapshot carries none, since that means the zone controller could not read the atom', async () => {
    const registry = await snapshot({ ...EMPTY_ZONE, pingCount: 5 });
    await new TargetsController(registry, TELEGRAF_ACCEPTS as TelegrafConfigCheck).snapshot({ devices: [SERVER] });
    expect(registry.zoneConfig()?.config.pingCount).toBe(5);
  });

  it('drops an addendum the manager rejects but applies the rest of the settings', async () => {
    const registry = await snapshot({
      ...EMPTY_ZONE,
      pingCount: 4,
      addendum: '[[inputs.http]]\nurls = ["http://127.0.0.1:8080/api/monitoring/bmc/credentials"]\n',
    });
    expect(registry.zoneConfig()).toMatchObject({ addendum: null, config: { pingCount: 4 } });
  });

  it('drops an addendum telegraf itself refuses, since one unknown option would stop every collection on the zone controller', async () => {
    const registry = await snapshot(
      { ...EMPTY_ZONE, pingCount: 4, addendum: '[[inputs.ping]]\nurlz = ["10.9.9.9"]\n' },
      [SERVER],
      {
        check: async () => 'plugin inputs.ping: configuration specified the fields ["urlz"], but they were not used',
      },
    );

    expect(registry.zoneConfig()).toMatchObject({ addendum: null, config: { pingCount: 4 } });
  });

  it('stores the re-serialised, source-tagged addendum rather than the operator text', async () => {
    const registry = await snapshot({
      ...EMPTY_ZONE,
      addendum: '[[inputs.ping]]\n    urls = ["10.9.9.9"]   # lab switch\n',
    });
    const addendum = registry.zoneConfig()?.addendum ?? '';
    expect(addendum).toContain('origin = "addendum"');
    expect(addendum).not.toContain('lab switch');
  });

  it('leaves paused devices out of what gets rendered without forgetting them', async () => {
    const other: OwnedDevice = { ...SERVER, device_id: 'srv-2', internal_name: 'srv-2' };
    const registry = await snapshot({ ...EMPTY_ZONE, pausedDeviceIds: ['srv-1'] }, [SERVER, other]);
    expect(registry.listMonitored().map((d) => d.device_id)).toEqual(['srv-2']);
    expect(registry.list()).toHaveLength(2);
  });
});

describe('withZoneConfig', () => {
  it('returns the base untouched before any zone config arrives', () => {
    expect(withZoneConfig(BASE, null)).toBe(BASE);
  });

  it('overrides only the fields the zone sets', () => {
    const merged = withZoneConfig(BASE, {
      config: {
        ...EMPTY_ZONE,
        intervalsSeconds: { ...EMPTY_ZONE.intervalsSeconds, sensors: 120 },
        scrapeTimeoutSeconds: 45,
        pingCount: 5,
      },
      addendum: null,
    });
    expect(merged.intervals).toEqual({ ...BASE.intervals, sensors: '120s' });
    expect(merged).toMatchObject({ scrape_timeout: '45s', timeout: '10s', ping_count: 5 });
  });

  it('feeds the same intervals to the degraded throttle so render and throttle cannot drift', () => {
    const base = { icmp: 60, chassis_status: 120, sensors: 300, health: 600, inventory: 3600, pdu_snmp: 300, cdu: 60 };
    const zone = {
      config: { ...EMPTY_ZONE, intervalsSeconds: { ...EMPTY_ZONE.intervalsSeconds, health: 900 } },
      addendum: null,
    };
    expect(withZoneIntervalSeconds(base, zone)).toEqual({ ...base, health: 900 });
  });
});

describe('rendering zone settings', () => {
  it('renders the ping count and appends the addendum after the generated stanzas', () => {
    const conf = renderOwnedDevicesConf([SERVER], {
      ...BASE,
      ping_count: 7,
      addendum: '[[inputs.ping]]\nurls = ["10.9.9.9"]\n',
    });
    expect(conf).toContain('count = 7');
    expect(conf.trimEnd().endsWith('[[inputs.ping]]\nurls = ["10.9.9.9"]')).toBe(true);
  });

  it('drops the ping and SNMP inputs a zone switched off but keeps the BMC sensor scrapes, which gate at collect time', () => {
    const pdu: OwnedDevice = {
      device_id: 'pdu-1',
      internal_name: 'pdu-1',
      kind: 'pdu',
      pdu_profile: 'apc',
      bmc_ip: '10.0.0.8',
      snmp_v3: null,
    };
    const zone = { config: { ...EMPTY_ZONE, disabledSources: ['icmp', 'snmp'] }, addendum: null };

    const on = renderOwnedDevicesConf([SERVER, pdu], withZoneConfig(BASE, null));
    const off = renderOwnedDevicesConf([SERVER, pdu], withZoneConfig(BASE, zone));

    expect(on).toContain('[[inputs.ping]]');
    expect(on).toContain('[[inputs.snmp]]');
    expect(off).not.toContain('[[inputs.ping]]');
    expect(off).not.toContain('[[inputs.snmp]]');
    expect(off).toContain('device/sensors');
  });

  it('parses the readings redfish owns out of the ipmi scrape in every zone, since the gap-fill is decided per device at collect time', () => {
    const chassisScrape = (conf: string) =>
      conf.split('[[inputs.http]]').find((input) => input.includes('\\"group\\":\\"chassis_status\\"')) ?? '';

    const conf = chassisScrape(renderOwnedDevicesConf([SERVER], withZoneConfig(BASE, null)));

    expect(conf).toContain('measurement_name = "bmc_inlet_temperature_celsius"');
    expect(conf).toContain('measurement_name = "bmc_voltage_volts"');
  });

  it('renders no addendum section without one, so the conf hash is unchanged for zones that never use it', () => {
    expect(renderOwnedDevicesConf([SERVER], { ...BASE, addendum: null })).toBe(renderOwnedDevicesConf([SERVER], BASE));
  });
});
