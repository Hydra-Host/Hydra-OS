import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { classifyRole, extractRole } from '@repo/monitoring-common';

import { bmcCredentials, type BmcCredentials } from '../../../common/bmc.types';
import { getMonitoringTierTracker, resetMonitoringTierTrackerForTests } from '../../common/monitoring-tier';
import { listOwnedDevices } from '../owned-devices-resolver';
import { OwnedDevicesResolverService } from '../owned-devices-resolver.service';
import { classifyPduVendor } from '../pdu-snmp-profiles';
import type { SnmpProbeTarget } from '../snmp-probe';
import type {
  ActiveDevicesPort,
  BmcCredentialsLookupPort,
  ZctrlPartitionerPort,
  InfraTargetsPort,
  PduVendorClassifierPort,
  SensorDemotionPort,
  TelegrafConfigWriterLogger,
} from '../telegraf-config-writer.types';

const TIMING = {
  activeDeviceRescanMs: 300_000,
  unresolvedRetryMs: 60_000,
  snmpProbeMs: 60_000,
  stateRefreshMs: 300_000,
  stateTtlMs: 900_000,
  halfOpenCooldownMs: 300_000,
  targetRefreshMs: 300_000,
};

const SILENT_LOGGER: TelegrafConfigWriterLogger = {
  info: async () => {},
  warning: async () => {},
};

const INFRA_TARGETS: InfraTargetsPort = {
  extractRole: (data) => extractRole(data),
  classifyRole: (role) => classifyRole(role),
};

const PDU_CLASSIFIER: PduVendorClassifierPort = {
  classifyPduVendor: (data) => classifyPduVendor(data),
};

function partitioner(owned: Set<string>): ZctrlPartitionerPort {
  return { owns: (id) => owned.has(id) };
}

function staticCreds(table: Record<string, BmcCredentials>): BmcCredentialsLookupPort {
  return { get: async (id) => table[id] ?? null };
}

function activeDevices(ids: string[], data: Record<string, Record<string, unknown>>): ActiveDevicesPort {
  return {
    iterActiveDeviceIds: async function* () {
      for (const id of ids) yield id;
    },
    getCachedDeviceTelemetry: async (id) => data[id] ?? null,
  };
}

function makeResolver(options: {
  owned: Set<string>;
  ids: string[];
  creds?: Record<string, BmcCredentials>;
  data?: Record<string, Record<string, unknown>>;
}): OwnedDevicesResolverService {
  return new OwnedDevicesResolverService(
    partitioner(options.owned),
    staticCreds(options.creds ?? {}),
    activeDevices(options.ids, options.data ?? {}),
    INFRA_TARGETS,
    PDU_CLASSIFIER,
    SILENT_LOGGER,
  );
}

describe('OwnedDevicesResolverService.listOwned', () => {
  it('resolves a server to its sealed BMC ip', async () => {
    const resolver = makeResolver({
      owned: new Set(['42']),
      ids: ['42'],
      creds: { '42': bmcCredentials('10.0.0.9', 'root', 'secret') },
      data: { '42': { role: { slug: 'server' } } },
    });

    const devices = await resolver.listOwned(TIMING);

    expect(devices).toEqual([
      {
        device_id: '42',
        kind: 'server',
        pdu_profile: null,
        bmc_ip: '10.0.0.9',
        address_families: ['ipmi'],
        icmp_addresses: { ipmi: '10.0.0.9' },
        monitoring_tier: undefined,
        sensors_disabled: false,
        internal_name: null,
      },
    ]);
  });

  it('excludes a server with no resolvable credentials', async () => {
    const resolver = makeResolver({
      owned: new Set(['42']),
      ids: ['42'],
      data: { '42': { role: { slug: 'server' } } },
    });

    expect(await resolver.listOwned(TIMING)).toEqual([]);
  });

  it('resolves a PDU to its vendor profile and mgmt ip', async () => {
    const resolver = makeResolver({
      owned: new Set(['pdu-1']),
      ids: ['pdu-1'],
      data: {
        'pdu-1': {
          role: { slug: 'pdu' },
          device_type: { slug: 'vertiv-geist-imd', manufacturer: { slug: 'vertiv' } },
          bmc_ip: '10.4.0.2',
        },
      },
    });

    const [device] = await resolver.listOwned(TIMING);

    expect(device).toMatchObject({ device_id: 'pdu-1', kind: 'pdu', pdu_profile: 'vertiv-geist', bmc_ip: '10.4.0.2' });
  });

  it('pushes only the ICMP addresses that are IP literals', async () => {
    const resolver = makeResolver({
      owned: new Set(['pdu-1']),
      ids: ['pdu-1'],
      data: {
        'pdu-1': {
          role: { slug: 'pdu' },
          device_type: { slug: 'vertiv-geist-imd', manufacturer: { slug: 'vertiv' } },
          bmc_ip: '10.4.0.2',
          private_ip: 'private.example.com',
          public_ip: '203.0.113.7',
        },
      },
    });

    const [device] = await resolver.listOwned(TIMING);

    expect(device).toMatchObject({
      address_families: ['ipmi', 'public'],
      icmp_addresses: { ipmi: '10.4.0.2', public: '203.0.113.7' },
    });
  });

  it('does not push a device whose management address is not an IP literal', async () => {
    const resolver = makeResolver({
      owned: new Set(['pdu-1']),
      ids: ['pdu-1'],
      data: { 'pdu-1': { role: { slug: 'pdu' }, bmc_ip: 'pdu.example.com' } },
    });

    expect(await resolver.listOwned(TIMING)).toEqual([]);
  });

  it('gives a PDU whose model names no vendor the profile its probed vendor oid falls under, and keeps asking the ones still unidentified', async () => {
    const schedule = vi.fn();
    const vendorOids: Record<string, string> = {
      'pdu-1': '1.3.6.1.4.1.52251.10.1.7',
      'pdu-2': '1.3.6.1.4.1.5225',
      'pdu-4': '1.3.6.1.4.1.318.1.3.4.5',
    };
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['pdu-1', 'pdu-2', 'pdu-3', 'pdu-4'])),
      staticCreds({}),
      activeDevices(['pdu-1', 'pdu-2', 'pdu-3', 'pdu-4'], {
        'pdu-1': {
          role: { slug: 'pdu' },
          device_type: { slug: 'mmp10', manufacturer: { slug: 'generic' } },
          bmc_ip: '10.4.0.2',
        },
        'pdu-2': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.3' },
        'pdu-3': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.4' },
        'pdu-4': {
          role: { slug: 'pdu' },
          device_type: { slug: 'vertiv-geist-imd', manufacturer: { slug: 'vertiv' } },
          bmc_ip: '10.4.0.5',
        },
      }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      {
        snmpCreds: { get: async () => null },
        snmpProbe: { schedule, vendorOidOf: (id) => vendorOids[id] },
      },
    );

    const devices = await resolver.listOwned(TIMING);

    expect(devices.map((device) => [device.device_id, device.pdu_profile])).toEqual([
      ['pdu-1', 'enconnex'],
      ['pdu-2', null],
      ['pdu-3', null],
      ['pdu-4', 'vertiv-geist'],
    ]);
    expect(
      schedule.mock.calls[0]?.[0].map((target: SnmpProbeTarget) => [target.deviceId, target.unidentified]),
    ).toEqual([
      ['pdu-1', undefined],
      ['pdu-2', true],
      ['pdu-3', true],
      ['pdu-4', undefined],
    ]);
  });

  it('pushes the v3 USM parameters of a PDU without its passphrases and schedules its probe', async () => {
    const schedule = vi.fn();
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['pdu-1', 'pdu-2'])),
      staticCreds({}),
      activeDevices(['pdu-1', 'pdu-2'], {
        'pdu-1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2' },
        'pdu-2': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.3' },
      }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      {
        snmpCreds: {
          get: async (id) =>
            id === 'pdu-1'
              ? {
                  version: '3',
                  v3: {
                    user: 'brokkr',
                    authProtocol: 'SHA256',
                    authPass: 'auth-pass',
                    privProtocol: 'AES128',
                    privPass: 'priv-pass',
                  },
                }
              : null,
        },
        snmpProbe: { schedule },
      },
    );

    const devices = await resolver.listOwned(TIMING);

    expect(devices.find((d) => d.device_id === 'pdu-1')?.snmp_v3).toEqual({
      user: 'brokkr',
      auth_protocol: 'SHA256',
      priv_protocol: 'AES128',
    });
    expect(devices.find((d) => d.device_id === 'pdu-2')?.snmp_v3).toBeNull();
    expect(JSON.stringify(devices)).not.toContain('pass');
    expect(schedule).toHaveBeenCalledWith(
      expect.arrayContaining([
        {
          deviceId: 'pdu-1',
          ip: '10.4.0.2',
          snmp: { version: '3', v3: expect.objectContaining({ authPass: 'auth-pass' }) },
          sharedCommunity: true,
          unidentified: true,
        },
        { deviceId: 'pdu-2', ip: '10.4.0.3', snmp: null, sharedCommunity: true, unidentified: true },
      ]),
      expect.any(Number),
      TIMING.snmpProbeMs,
    );

    // a zone with snmp off still resolves its pdus and switches but sends them no probe
    schedule.mockClear();
    await resolver.listOwned({ ...TIMING, snmpProbeMs: null });
    expect(schedule).not.toHaveBeenCalled();
  });

  it('leaves a pdu unresolved when its snmp secret cannot be read, rather than caching it as having none', async () => {
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['pdu-1'])),
      staticCreds({}),
      activeDevices(['pdu-1'], { 'pdu-1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2' } }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      {
        snmpCreds: {
          get: async () => {
            throw new Error('redis down');
          },
        },
      },
    );

    expect(await resolver.listOwned(TIMING)).toEqual([]);
  });

  it("hands the lookup the device's telemetry atom, which decides between its own secret and the zone default, and polls with what comes back", async () => {
    const telemetry = {
      role: { slug: 'pdu' },
      bmc_ip: '10.4.0.2',
      snmp_own_secret: false,
      snmp_default_purpose: 'SNMP_PDU',
    };
    const get = vi.fn(async () => ({ version: '2c' as const, community: 'zone-comm' }));
    const schedule = vi.fn();
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['pdu-1'])),
      staticCreds({}),
      activeDevices(['pdu-1'], { 'pdu-1': telemetry }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      { snmpCreds: { get }, snmpProbe: { schedule } },
    );

    const [device] = await resolver.listOwned(TIMING);

    expect(get).toHaveBeenCalledWith('pdu-1', telemetry);
    expect(device?.snmp_community).toBe('zone-comm');
    expect(schedule.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ deviceId: 'pdu-1', snmp: { version: '2c', community: 'zone-comm' } }),
    ]);
  });

  it('passes the trimmed Device.internalName from the device atom, and null without one', async () => {
    const resolver = makeResolver({
      owned: new Set(['pdu-1', 'pdu-2', 'pdu-3']),
      ids: ['pdu-1', 'pdu-2', 'pdu-3'],
      data: {
        'pdu-1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2', internal_name: ' PDU-R12-A ' },
        'pdu-2': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.3', internal_name: '' },
        'pdu-3': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.4' },
      },
    });

    const devices = await resolver.listOwned(TIMING);

    expect(Object.fromEntries(devices.map((d) => [d.device_id, d.internal_name]))).toEqual({
      'pdu-1': 'PDU-R12-A',
      'pdu-2': null,
      'pdu-3': null,
    });
  });

  it('pushes a Device.internalName with dollar signs unchanged, for the manager to escape', async () => {
    const resolver = makeResolver({
      owned: new Set(['pdu-1']),
      ids: ['pdu-1'],
      data: { 'pdu-1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2', internal_name: 'pdu-${A}' } },
    });

    const devices = await resolver.listOwned(TIMING);

    expect(devices.map((d) => d.internal_name)).toEqual(['pdu-${A}']);
  });

  it.each(['a@{store:secret}'])(
    'pushes no Device.internalName that telegraf would expand: %j',
    async (internalName) => {
      const resolver = makeResolver({
        owned: new Set(['pdu-1']),
        ids: ['pdu-1'],
        data: { 'pdu-1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2', internal_name: internalName } },
      });

      const devices = await resolver.listOwned(TIMING);

      expect(devices.map((d) => d.internal_name)).toEqual([null]);
    },
  );

  it.each([
    ['community', { version: '2c' as const, community: 'a@{store:secret}' }],
    [
      'user',
      {
        version: '3' as const,
        v3: { user: 'a@{store:secret}', authProtocol: 'SHA' as const, authPass: 'x' },
      },
    ],
  ])('keeps a device whose SNMP %s telegraf would expand as a secret reference, without its SNMP part', async (_label, snmp) => {
    const schedule = vi.fn();
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['pdu-1'])),
      staticCreds({}),
      activeDevices(['pdu-1'], { 'pdu-1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2' } }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      { snmpCreds: { get: async () => snmp }, snmpProbe: { schedule } },
    );

    const devices = await resolver.listOwned(TIMING);

    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({
      device_id: 'pdu-1',
      bmc_ip: '10.4.0.2',
      snmp_community: null,
      snmp_v3: null,
      snmp_refused: true,
    });
    expect(schedule).toHaveBeenCalledWith(
      [expect.objectContaining({ deviceId: 'pdu-1', snmp: null, sharedCommunity: false })],
      expect.any(Number),
      TIMING.snmpProbeMs,
    );
  });

  it('warns once per device and field about a value telegraf would expand, across re-resolves', async () => {
    const warning = vi.fn(async (_message: string, _context?: unknown) => {});
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['pdu:1'])),
      staticCreds({}),
      activeDevices(['pdu:1'], {
        'pdu:1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2', internal_name: 'a@{store:secret}' },
      }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      { info: async () => {}, warning },
      '',
      { snmpCreds: { get: async () => ({ version: '2c', community: 'a@{b}' }) } },
    );
    const retime = { ...TIMING, targetRefreshMs: 0, unresolvedRetryMs: 0 };

    await resolver.listOwned(retime);
    await resolver.listOwned(retime);
    await resolver.listOwned(retime);

    const messages = warning.mock.calls.map(([message]) => message);
    expect(messages.filter((m) => m.includes('internal_name'))).toHaveLength(1);
    expect(messages.filter((m) => m.includes('SNMP identity'))).toHaveLength(1);
    expect(messages.find((m) => m.includes('internal_name'))).toMatch(/the device is not collected$/);
    expect(messages.find((m) => m.includes('SNMP identity'))).toMatch(/not polling it over SNMP$/);
  });

  it('keeps a v2c community with a dollar sign', async () => {
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['pdu-1'])),
      staticCreds({}),
      activeDevices(['pdu-1'], { 'pdu-1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2' } }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      { snmpCreds: { get: async () => ({ version: '2c', community: 'pa$sword' }) } },
    );

    const devices = await resolver.listOwned(TIMING);

    expect(devices[0]).toMatchObject({ snmp_community: 'pa$sword' });
  });

  it('skips routers, which share the switch slug but have no SNMP profile', async () => {
    const resolver = makeResolver({
      owned: new Set(['rt-1']),
      ids: ['rt-1'],
      data: {
        'rt-1': { role: 'network-switch', device_role: 'Router', bmc_ip: '10.100.0.9' },
      },
    });

    expect(await resolver.listOwned(TIMING)).toEqual([]);
  });

  it('excludes devices this zone controller does not own', async () => {
    const resolver = makeResolver({
      owned: new Set(['42']),
      ids: ['42', '99'],
      creds: {
        '42': bmcCredentials('10.0.0.9', 'root', 'secret'),
        '99': bmcCredentials('10.0.0.10', 'root', 'secret'),
      },
      data: { '42': { role: { slug: 'server' } }, '99': { role: { slug: 'server' } } },
    });

    const devices = await resolver.listOwned(TIMING);

    expect(devices.map((d) => d.device_id)).toEqual(['42']);
  });

  it('resolves a switch to its mgmt ip, os profile and per-device v2c community, and probes it', async () => {
    const schedule = vi.fn();
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['sw-1', 'sw-2'])),
      staticCreds({}),
      activeDevices(['sw-1', 'sw-2'], {
        'sw-1': {
          role: { slug: 'network-switch' },
          device_type: { slug: 'sn3800', model: 'SN3800', manufacturer: { name: 'NVIDIA' } },
          bmc_ip: '10.100.0.2',
        },
        'sw-2': {
          role: { slug: 'network-switch' },
          device_type: { slug: 'mikrotik-crs354' },
          bmc_ip: '10.100.0.3',
        },
      }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      {
        snmpCreds: { get: async (id) => (id === 'sw-1' ? { version: '2c', community: 'loc-comm' } : null) },
        snmpProbe: { schedule },
      },
    );

    const devices = await resolver.listOwned(TIMING);

    expect(devices.find((d) => d.device_id === 'sw-1')).toMatchObject({
      kind: 'switch',
      bmc_ip: '10.100.0.2',
      switch_nos: 'nvos',
      snmp_community: 'loc-comm',
      snmp_v3: null,
    });
    expect(devices.find((d) => d.device_id === 'sw-2')).toMatchObject({ switch_nos: null, snmp_community: null });
    expect(schedule).toHaveBeenCalledWith(
      expect.arrayContaining([
        { deviceId: 'sw-1', ip: '10.100.0.2', snmp: { version: '2c', community: 'loc-comm' }, sharedCommunity: false },
      ]),
      expect.any(Number),
      TIMING.snmpProbeMs,
    );
  });
});

describe('listOwnedDevices sensor demotion', () => {
  it('marks a demoted device sensors_disabled and leaves siblings enabled', async () => {
    const demoted: SensorDemotionPort = { isDemoted: async (id) => id === '42' };
    const devices = await listOwnedDevices({
      partitioner: partitioner(new Set(['42', '7'])),
      credsLookup: staticCreds({
        '42': bmcCredentials('10.0.0.9', 'root', 'secret'),
        '7': bmcCredentials('10.0.0.7', 'root', 'secret'),
      }),
      activeDevices: activeDevices(['42', '7'], {
        '42': { role: { slug: 'server' } },
        '7': { role: { slug: 'server' } },
      }),
      infraTargets: INFRA_TARGETS,
      pduClassifier: PDU_CLASSIFIER,
      sensorDemotion: demoted,
      logger: SILENT_LOGGER,
      jobId: '',
      appClassName: 'test',
      warnedNoScrapeTarget: new Set<string>(),
      warnedUnsafeFields: new Map<string, Set<string>>(),
      timing: TIMING,
    });
    const byId = Object.fromEntries(devices.map((d) => [d.device_id, d.sensors_disabled]));
    expect(byId['42']).toBe(true);
    expect(byId['7']).toBe(false);
  });
});

describe('OwnedDevicesResolverService publisher-tick cost', () => {
  const srvData = (ip: string): Record<string, unknown> => ({
    role: 'marketplace-hosts',
    bmc_ip: ip,
  });

  function countingResolver(
    data: Record<string, Record<string, unknown>>,
    creds: Record<string, BmcCredentials>,
  ): {
    resolver: OwnedDevicesResolverService;
    reads: () => number;
  } {
    let reads = 0;
    const devices: ActiveDevicesPort = {
      iterActiveDeviceIds: async function* () {
        for (const id of Object.keys(data)) yield id;
      },
      getCachedDeviceTelemetry: async (id) => {
        reads += 1;
        return data[id] ?? null;
      },
    };
    const credsLookup: BmcCredentialsLookupPort = {
      get: async (id) => {
        reads += 1;
        return creds[id] ?? null;
      },
    };
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(Object.keys(data))),
      credsLookup,
      devices,
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
    );
    return { resolver, reads: () => reads };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    resetMonitoringTierTrackerForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetMonitoringTierTrackerForTests();
  });

  it('reuses device facts between ticks instead of re-reading redis', async () => {
    const { resolver, reads } = countingResolver(
      { 'srv-1': srvData('10.0.0.5') },
      { 'srv-1': bmcCredentials('10.0.0.5', 'u', 'p') },
    );
    await resolver.listOwned(TIMING);
    const afterFirst = reads();
    vi.advanceTimersByTime(10_000);
    const second = await resolver.listOwned(TIMING);
    expect(second.map((d) => d.bmc_ip)).toEqual(['10.0.0.5']);
    expect(reads()).toBe(afterFirst);
  });

  it('stops emitting a device that left the zone and forgets its cached facts', async () => {
    const data: Record<string, Record<string, unknown>> = {
      'srv-1': srvData('10.0.0.5'),
      'srv-2': srvData('10.0.0.6'),
    };
    const creds = { 'srv-1': bmcCredentials('10.0.0.5', 'u', 'p'), 'srv-2': bmcCredentials('10.0.0.6', 'u', 'p') };
    const { resolver, reads } = countingResolver(data, creds);
    await resolver.listOwned(TIMING);

    const gone = data['srv-2'];
    delete data['srv-2'];
    vi.advanceTimersByTime(10_000);
    expect((await resolver.listOwned(TIMING)).map((d) => d.device_id)).toEqual(['srv-1']);

    // back inside the refresh window, a re-read proves the old entry was pruned rather than reused
    data['srv-2'] = gone;
    const beforeReturn = reads();
    vi.advanceTimersByTime(10_000);
    expect((await resolver.listOwned(TIMING)).map((d) => d.device_id).sort()).toEqual(['srv-1', 'srv-2']);
    expect(reads()).toBeGreaterThan(beforeReturn);
  });

  it('keeps a device on its last resolved target while its atom read fails, and re-resolves it once reads recover', async () => {
    const data: Record<string, Record<string, unknown>> = { 'srv-1': srvData('10.0.0.5') };
    let redisDown = false;
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['srv-1'])),
      staticCreds({ 'srv-1': bmcCredentials('10.0.0.5', 'u', 'p') }),
      {
        iterActiveDeviceIds: async function* () {
          yield 'srv-1';
        },
        getCachedDeviceTelemetry: async (id) => {
          if (redisDown) throw new Error('redis down');
          return data[id] ?? null;
        },
      },
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
    );
    await resolver.listOwned(TIMING);

    redisDown = true;
    vi.advanceTimersByTime(TIMING.targetRefreshMs + 1);
    expect((await resolver.listOwned(TIMING)).map((d) => d.bmc_ip)).toEqual(['10.0.0.5']);

    redisDown = false;
    data['srv-1'] = { role: 'pdu' };
    vi.advanceTimersByTime(TIMING.unresolvedRetryMs);
    expect(await resolver.listOwned(TIMING)).toEqual([]);
  });

  it('resolves stale devices side by side under a bound, so slow secret lookups do not add up across a zone', async () => {
    vi.useRealTimers();
    const ids = Array.from({ length: 20 }, (_, i) => `srv-${i}`);
    let inFlight = 0;
    let peak = 0;
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(ids)),
      {
        get: async (id) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          return bmcCredentials(`10.0.0.${id.slice(4)}`, 'u', 'p');
        },
      },
      activeDevices(ids, Object.fromEntries(ids.map((id) => [id, srvData('10.0.0.1')]))),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
    );

    const owned = await resolver.listOwned(TIMING);

    expect(owned.map((d) => d.device_id)).toEqual(ids);
    expect(peak).toBe(8);
  });

  it('retries a device that failed its first lookup after the unresolved window, not on every tick', async () => {
    let lookups = 0;
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['pdu-1'])),
      staticCreds({}),
      activeDevices(['pdu-1'], { 'pdu-1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2' } }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      {
        snmpCreds: {
          get: async () => {
            lookups += 1;
            throw new Error('render timed out');
          },
        },
      },
    );
    expect(await resolver.listOwned(TIMING)).toEqual([]);

    vi.advanceTimersByTime(TIMING.unresolvedRetryMs - 1_000);
    await resolver.listOwned(TIMING);
    expect(lookups).toBe(1);

    vi.advanceTimersByTime(1_000);
    await resolver.listOwned(TIMING);
    expect(lookups).toBe(2);
  });

  it('keeps a pdu on its last credentials while its secret lookup fails, and retries after the unresolved window, not every tick', async () => {
    let lookups = 0;
    let hubDown = false;
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['pdu-1'])),
      staticCreds({}),
      activeDevices(['pdu-1'], { 'pdu-1': { role: { slug: 'pdu' }, bmc_ip: '10.4.0.2' } }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      {
        snmpCreds: {
          get: async () => {
            lookups += 1;
            if (hubDown) throw new Error('render timed out');
            return { version: '2c', community: 'own-comm' };
          },
        },
      },
    );
    await resolver.listOwned(TIMING);

    hubDown = true;
    vi.advanceTimersByTime(TIMING.targetRefreshMs + 1);
    expect((await resolver.listOwned(TIMING))[0]?.snmp_community).toBe('own-comm');
    const afterFailure = lookups;

    vi.advanceTimersByTime(10_000);
    await resolver.listOwned(TIMING);
    expect(lookups).toBe(afterFailure);

    vi.advanceTimersByTime(TIMING.unresolvedRetryMs);
    await resolver.listOwned(TIMING);
    expect(lookups).toBe(afterFailure + 1);
  });

  it('reads an announced device again on the next tick and marks its secrets as changed for the manager', async () => {
    const data = { 'srv-1': srvData('10.0.0.5') };
    const { resolver, reads } = countingResolver(data, { 'srv-1': bmcCredentials('10.0.0.5', 'u', 'p') });
    expect((await resolver.listOwned(TIMING))[0]?.secrets_rev).toBeUndefined();
    const afterFirst = reads();

    data['srv-1'] = srvData('10.0.0.9');
    resolver.invalidate(['srv-1']);
    const [device] = await resolver.listOwned(TIMING);

    expect(reads()).toBeGreaterThan(afterFirst);
    expect(device?.secrets_rev).toBe(1);
  });

  it('does not keep a target read while a change to the device was being announced, since the read may predate it', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started: () => void = () => undefined;
    const reading = new Promise<void>((resolve) => (started = resolve));
    let lookups = 0;
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['srv-1'])),
      {
        get: async () => {
          lookups += 1;
          started();
          if (lookups === 1) await gate;
          return bmcCredentials('10.0.0.5', 'u', 'p');
        },
      },
      activeDevices(['srv-1'], { 'srv-1': srvData('10.0.0.5') }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
    );

    const first = resolver.listOwned(TIMING);
    await reading;
    resolver.invalidate(['srv-1']);
    release();
    await first;
    await resolver.listOwned(TIMING);

    expect(lookups).toBe(2);
  });

  it('asks for a rescan when devices are announced, so a new device is picked up without waiting for the scan timer', async () => {
    const rescan = vi.fn();
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set()),
      staticCreds({}),
      { ...activeDevices([], {}), rescan },
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
    );

    resolver.invalidate(['new-device']);

    expect(rescan).toHaveBeenCalledTimes(1);
  });

  it('tells the credential cache to drop an announced device, which otherwise holds its credentials indefinitely', async () => {
    const invalidate = vi.fn();
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['srv-1'])),
      staticCreds({ 'srv-1': bmcCredentials('10.0.0.5', 'u', 'p') }),
      activeDevices(['srv-1'], { 'srv-1': srvData('10.0.0.5') }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      { credentialCache: { invalidate } },
    );

    resolver.invalidate(['srv-1']);

    expect(invalidate).toHaveBeenCalledWith('srv-1');
  });

  it('catches a credential change whose announcement was missed on the backstop re-read, and only then', async () => {
    const invalidate = vi.fn();
    const creds = { 'srv-1': bmcCredentials('10.0.0.5', 'u', 'old') };
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['srv-1'])),
      staticCreds(creds),
      activeDevices(['srv-1'], { 'srv-1': srvData('10.0.0.5') }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      { credentialCache: { invalidate } },
    );
    await resolver.listOwned(TIMING);

    vi.advanceTimersByTime(TIMING.targetRefreshMs + 1);
    expect((await resolver.listOwned(TIMING))[0]?.secrets_rev).toBeUndefined();
    expect(invalidate).not.toHaveBeenCalled();

    creds['srv-1'] = bmcCredentials('10.0.0.5', 'u', 'rotated');
    vi.advanceTimersByTime(TIMING.targetRefreshMs + 1);
    await resolver.listOwned(TIMING);
    expect(invalidate).toHaveBeenCalledWith('srv-1');
    expect((await resolver.listOwned(TIMING))[0]?.secrets_rev).toBe(1);
  });

  it('picks up a health demotion within five minutes without reading the address or credentials again', async () => {
    let demoted = false;
    let credReads = 0;
    const resolver = new OwnedDevicesResolverService(
      partitioner(new Set(['srv-1'])),
      { get: async () => ((credReads += 1), bmcCredentials('10.0.0.5', 'u', 'p')) },
      activeDevices(['srv-1'], { 'srv-1': srvData('10.0.0.5') }),
      INFRA_TARGETS,
      PDU_CLASSIFIER,
      SILENT_LOGGER,
      '',
      { sensorDemotion: { isDemoted: async () => demoted } },
    );
    const hourly = { ...TIMING, targetRefreshMs: 3_600_000 };
    expect((await resolver.listOwned(hourly))[0]?.sensors_disabled).toBe(false);

    demoted = true;
    vi.advanceTimersByTime(60_000);
    expect((await resolver.listOwned(hourly))[0]?.sensors_disabled).toBe(false);

    vi.advanceTimersByTime(300_000);
    expect((await resolver.listOwned(hourly))[0]?.sensors_disabled).toBe(true);
    expect(credReads).toBe(1);
  });

  it('still reports a tier change on the next tick because the tier comes from memory', async () => {
    const { resolver, reads } = countingResolver(
      { 'srv-1': srvData('10.0.0.5') },
      { 'srv-1': bmcCredentials('10.0.0.5', 'u', 'p') },
    );
    expect((await resolver.listOwned(TIMING))[0]?.monitoring_tier).toBeUndefined();
    const afterFirst = reads();
    for (let i = 0; i < 5; i++) getMonitoringTierTracker().record('srv-1', 'auth_reject', Date.now());
    vi.advanceTimersByTime(10_000);
    expect((await resolver.listOwned(TIMING))[0]?.monitoring_tier).toBe('unauthorized');
    expect(reads()).toBe(afterFirst);
  });

  it('reports a tier only once an outcome is known, so a new device is not shown as ok before it is probed', async () => {
    const { resolver } = countingResolver(
      { 'srv-1': srvData('10.0.0.5') },
      { 'srv-1': bmcCredentials('10.0.0.5', 'u', 'p') },
    );
    expect((await resolver.listOwned(TIMING))[0]?.monitoring_tier).toBeUndefined();
    getMonitoringTierTracker().record('srv-1', 'success', Date.now());
    vi.advanceTimersByTime(10_000);
    expect((await resolver.listOwned(TIMING))[0]?.monitoring_tier).toBe('full');
  });

  it('re-reads device facts once the refresh window passes so ip and role changes land', async () => {
    const data = { 'srv-1': srvData('10.0.0.5') };
    const creds = { 'srv-1': bmcCredentials('10.0.0.5', 'u', 'p') };
    const { resolver } = countingResolver(data, creds);
    await resolver.listOwned(TIMING);
    data['srv-1'] = srvData('10.0.0.9');
    creds['srv-1'] = bmcCredentials('10.0.0.9', 'u', 'p');
    vi.advanceTimersByTime(299_000);
    expect((await resolver.listOwned(TIMING))[0]?.bmc_ip).toBe('10.0.0.5');
    vi.advanceTimersByTime(1_000);
    expect((await resolver.listOwned(TIMING))[0]?.bmc_ip).toBe('10.0.0.9');
  });

  it('re-reads device facts on the refresh window the timing passes, so a zone can pick up changes sooner', async () => {
    const data = { 'srv-1': srvData('10.0.0.5') };
    const creds = { 'srv-1': bmcCredentials('10.0.0.5', 'u', 'p') };
    const { resolver } = countingResolver(data, creds);
    const timing = { ...TIMING, targetRefreshMs: 60_000 };
    await resolver.listOwned(timing);
    data['srv-1'] = srvData('10.0.0.9');
    creds['srv-1'] = bmcCredentials('10.0.0.9', 'u', 'p');
    vi.advanceTimersByTime(60_000);
    expect((await resolver.listOwned(timing))[0]?.bmc_ip).toBe('10.0.0.9');
  });

  it('retries an unresolved device after the configured retry window rather than the full refresh window', async () => {
    const timing = { ...TIMING, unresolvedRetryMs: 20_000 };
    const creds: Record<string, BmcCredentials> = {};
    const { resolver } = countingResolver({ 'srv-2': srvData('10.0.0.5') }, creds);
    expect(await resolver.listOwned(timing)).toEqual([]);
    creds['srv-2'] = bmcCredentials('10.0.0.5', 'u', 'p');
    vi.advanceTimersByTime(19_000);
    expect(await resolver.listOwned(timing)).toEqual([]);
    vi.advanceTimersByTime(1_000);
    expect((await resolver.listOwned(timing)).map((d) => d.device_id)).toEqual(['srv-2']);
  });
});
