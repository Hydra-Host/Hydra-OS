import { targetDeviceSchema } from '@repo/monitoring-common';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { logWarning } from '../../../logger';
import { PDU_PROFILES, pduProfileMetricNames } from '../pdu-snmp-profiles';
import { CORRECTED_LABELS } from '../resolved-labels';
import { SnmpSecretStore, snmpSecretKey } from '../snmp-secret-store';
import { STATIC_LABELS } from '../static-labels';
import { SWITCH_METRIC_NAMES, SWITCH_SNMP_GROUPS } from '../switch-snmp-profile';
import {
  type OwnedDevice,
  type RenderConfig,
  renderOwnedDevicesConf,
  resetTelegrafRendererForTests,
  rowLabelProcessors,
  staticLabelMap,
  unitRowProcessors,
} from '../telegraf-config-renderer.service';

vi.mock('../../../logger', () => ({ logWarning: vi.fn() }));

const CONFIG: RenderConfig = { zctrl_api_url: 'http://zctrl:8080', sensors_base_url: 'http://127.0.0.1:18090' };
const V2_PDU: OwnedDevice = {
  device_id: 'pdu-v2',
  internal_name: 'pdu-v2',
  kind: 'pdu',
  pdu_profile: 'apc',
  bmc_ip: '10.0.0.8',
  snmp_v3: null,
};
const V3_PDU: OwnedDevice = {
  device_id: 'pdu-v3',
  internal_name: 'pdu-v3',
  kind: 'pdu',
  pdu_profile: 'apc',
  bmc_ip: '10.0.0.9',
  snmp_v3: { user: 'brokkr', auth_protocol: 'SHA256', priv_protocol: 'AES256' },
};

function snmpBlockFor(conf: string, ip: string): string {
  const start = conf.indexOf(`agents = ["udp://${ip}:161"]`);
  if (start === -1) return '';
  const end = conf.indexOf('[inputs.snmp.tags]', start);
  return conf.slice(start, end);
}

describe('renderOwnedDevicesConf SNMP v3', () => {
  beforeEach(() => resetTelegrafRendererForTests());

  it('polls a ready v3 PDU with secret-store references, never the passphrases themselves', () => {
    const conf = renderOwnedDevicesConf([V3_PDU], {
      ...CONFIG,
      snmp_v3_ready: ['pdu-v3'],
      snmp_secrets_revision: 'r1',
    });
    const block = snmpBlockFor(conf, '10.0.0.9');

    expect(block).toContain('version = 3');
    expect(block).toContain('sec_name = "brokkr"');
    expect(block).toContain('sec_level = "authPriv"');
    expect(block).toContain('auth_protocol = "SHA256"');
    expect(block).toContain('auth_password = "@{brokkr:snmp_pdu_v3_auth}"');
    expect(block).toContain('priv_protocol = "AES256C"');
    expect(block).toContain('priv_password = "@{brokkr:snmp_pdu_v3_priv}"');
    expect(block).not.toContain('community');
    expect(conf).toContain(
      '[[secretstores.http]]\n  id = "brokkr"\n  url = "http://127.0.0.1:18090/api/telegraf/secrets"\n' +
        '  headers = { "x-bridge-credentials-token" = "${BRIDGE_CREDENTIALS_TOKEN}" }',
    );
    expect(conf).toContain('# snmp secrets revision: r1');
  });

  it('renders authNoPriv without privacy settings', () => {
    const device = { ...V3_PDU, snmp_v3: { user: 'brokkr', auth_protocol: 'SHA' as const, priv_protocol: null } };
    const block = snmpBlockFor(renderOwnedDevicesConf([device], { ...CONFIG, snmp_v3_ready: ['pdu-v3'] }), '10.0.0.9');

    expect(block).toContain('sec_level = "authNoPriv"');
    expect(block).not.toContain('priv_');
  });

  it('renders no SNMP input for a v3 PDU whose passphrases are not fetched, since a missing secret fails the whole config', () => {
    const conf = renderOwnedDevicesConf([V3_PDU, V2_PDU], { ...CONFIG, snmp_v3_ready: [] });

    expect(snmpBlockFor(conf, '10.0.0.9')).toBe('');
    expect(conf).not.toContain('[[secretstores.http]]');
    expect(snmpBlockFor(conf, '10.0.0.8')).toContain('version = 2');
  });

  it('renders no snmp input for a PDU whose own snmp identity was refused', () => {
    const conf = renderOwnedDevicesConf([{ ...V2_PDU, snmp_refused: true }], CONFIG);

    expect(snmpBlockFor(conf, '10.0.0.8')).toBe('');
    expect(conf).not.toContain('PDU_SNMP_COMMUNITY');
  });

  it('stops polling a v3 PDU whose credentials are rejected but keeps v2c PDUs in the same tier', () => {
    const conf = renderOwnedDevicesConf(
      [
        { ...V3_PDU, monitoring_tier: 'unauthorized' },
        { ...V2_PDU, monitoring_tier: 'unauthorized' },
      ],
      { ...CONFIG, snmp_v3_ready: ['pdu-v3'] },
    );

    expect(snmpBlockFor(conf, '10.0.0.9')).toBe('');
    expect(snmpBlockFor(conf, '10.0.0.8')).toContain('community = "${PDU_SNMP_COMMUNITY}"');
  });

  it('stops polling a suspended PDU on either version and drops the secret store it no longer references', () => {
    const conf = renderOwnedDevicesConf(
      [
        { ...V3_PDU, monitoring_tier: 'suspended' },
        { ...V2_PDU, monitoring_tier: 'suspended' },
      ],
      { ...CONFIG, snmp_v3_ready: ['pdu-v3'] },
    );

    expect(snmpBlockFor(conf, '10.0.0.9')).toBe('');
    expect(snmpBlockFor(conf, '10.0.0.8')).toBe('');
    expect(conf).not.toContain('[[secretstores.http]]');
  });
});

describe('renderOwnedDevicesConf switches', () => {
  beforeEach(() => resetTelegrafRendererForTests());

  const SWITCH: OwnedDevice = {
    device_id: 'sw-1',
    internal_name: 'sw-1',
    kind: 'switch',
    bmc_ip: '10.100.0.5',
    icmp_addresses: { ipmi: '10.100.0.5' },
    switch_nos: 'cumulus',
    snmp_community: 'loc"comm',
    snmp_v3: null,
  };
  const INTERVALS: RenderConfig = {
    ...CONFIG,
    intervals: { chassis_status: '120s', sensors: '300s', health: '600s', inventory: '3600s' },
  };

  function inputFor(conf: string, name: string): string {
    const start = conf.indexOf(`name = "${name}"`);
    if (start === -1) return '';
    const end = conf.indexOf('[[inputs.', start);
    return conf.slice(start, end === -1 ? undefined : end);
  }

  it('polls each SNMP group at the matching zone interval with the community of the switch', () => {
    const conf = renderOwnedDevicesConf([SWITCH], INTERVALS);

    expect(inputFor(conf, 'switch_system')).toContain('interval = "600s"');
    expect(inputFor(conf, 'switch_cpu')).toContain('interval = "120s"');
    expect(inputFor(conf, 'switch_if')).toContain('interval = "300s"');
    expect(inputFor(conf, 'switch_sensor')).toContain('interval = "300s"');
    expect(inputFor(conf, 'switch_storage')).toContain('interval = "600s"');
    expect(inputFor(conf, 'switch_entity')).toBe('');
    expect(inputFor(conf, 'switch_if')).toContain('community = "loc\\"comm"');
    expect(inputFor(conf, 'switch_if')).toContain('vendor = "Cumulus"');
    expect(conf).toContain(
      'namepass = ["switch_system", "switch_cpu", "switch_if", "switch_sensor", "switch_storage"]',
    );
    expect(conf).toContain('"switch_interface_bits_in": {');
    expect(conf).not.toContain('/api/monitoring/device/sensors');
  });

  it.each([
    ['without an SNMP secret', { snmp_community: null }],
    ['whose OS has no profile', { switch_nos: null }],
    ['that the probe found unreachable', { monitoring_tier: 'suspended' as const }],
  ])('renders only ICMP for a switch %s', (_label, overrides) => {
    const conf = renderOwnedDevicesConf([{ ...SWITCH, ...overrides }], INTERVALS);

    expect(conf).not.toContain('[[inputs.snmp]]');
    expect(conf).not.toContain('switch_interface_bits_in');
    expect(conf).toContain('urls = ["10.100.0.5"]');
  });

  function switchStarlark(conf: string): string {
    const start = conf.indexOf('[[processors.starlark]]\n  namepass = ["switch_system"');
    return conf.slice(start, conf.indexOf("'''\n", conf.indexOf("source = '''", start) + 13) + 4);
  }

  it('emits exactly the series SWITCH_METRIC_NAMES labels, each with a static-labels entry', () => {
    const starlark = switchStarlark(renderOwnedDevicesConf([SWITCH], CONFIG));
    const inputs = new Set(SWITCH_SNMP_GROUPS.map((group) => group.name));
    const emitted = new Set(
      [...starlark.matchAll(/"(switch_[a-z_]*)"/g)].map((match) => match[1] ?? '').filter((name) => !inputs.has(name)),
    );

    expect([...emitted].sort()).toEqual([...SWITCH_METRIC_NAMES].sort());
    expect(SWITCH_METRIC_NAMES.filter((name) => STATIC_LABELS[name] === undefined)).toEqual([]);
  });

  it('pins the switch starlark processor telegraf executes', async () => {
    await expect(switchStarlark(renderOwnedDevicesConf([SWITCH], CONFIG))).toMatchFileSnapshot(
      './__snapshots__/switch-starlark.star',
    );
  });

  it('polls a PDU with its own v2c community instead of the shared one when it has a v2c secret', () => {
    const conf = renderOwnedDevicesConf([{ ...V2_PDU, snmp_community: 'pdu-comm' }], CONFIG);

    expect(snmpBlockFor(conf, '10.0.0.8')).toContain('community = "pdu-comm"');
    expect(conf).not.toContain('PDU_SNMP_COMMUNITY');
  });

  it('polls a BayTech PDU from its own tree and keeps its vendor tag where the catalog names another vendor for the metric', () => {
    const baytech: OwnedDevice = { ...V2_PDU, pdu_profile: 'baytech', snmp_community: 'pdu-comm' };
    const conf = renderOwnedDevicesConf([baytech], CONFIG);
    const input = conf.slice(conf.indexOf('agents = ["udp://10.0.0.8:161"]'));

    expect(input).toContain('vendor = "baytech"');
    expect(input).toContain('oid = "1.3.6.1.4.1.4779.1.3.5.9.1.6"');
    expect(conf).toContain('Unit ${1} Breaker ${2}');
    const labels = staticLabelMap([baytech]);
    expect(labels['pdu_branch_voltage_volts']).toEqual({ component: 'pdu', metric_type: 'voltage' });
    expect(labels['pdu_temperature_celsius']).toEqual({ component: 'pdu', metric_type: 'temperature' });
    expect(labels['pdu_branch_power_watts']).toEqual({ component: 'pdu', metric_type: 'power', power_type: 'real' });
  });

  it('has a label entry for every metric a PDU profile emits, bar the geist and apc names that already ship unlabelled', () => {
    const names = Object.values(PDU_PROFILES).flatMap(pduProfileMetricNames);

    expect(names.filter((name) => STATIC_LABELS[name] === undefined && CORRECTED_LABELS[name] === undefined)).toEqual([
      'pdu_outlet_switch_state',
      'pdu_outlet_switch_relay_failure',
      'pdu_temp_temperature_celsius',
      'pdu_thd_temperature_celsius',
      'pdu_thd_humidity_percent',
      'pdu_thd_dew_point_celsius',
    ]);
  });

  it('labels APC phase and bank rows with their dimension and noun, scoped to the apc vendor', () => {
    const apc: OwnedDevice = { ...V2_PDU, pdu_profile: 'apc', snmp_community: 'pdu-comm' };
    const conf = renderOwnedDevicesConf([apc], CONFIG);
    const block = (measurement: string): string => {
      const start = conf.indexOf(`[[processors.starlark]]\n  namepass = ["${measurement}"]`);
      return start === -1 ? '' : conf.slice(start, conf.indexOf('vendor = ["apc"]', start));
    };

    expect(block('pdu_phase')).toContain('DIMENSION = "phase"');
    expect(block('pdu_phase')).toContain('NOUN = "Phase"');
    expect(block('pdu_branch')).toContain('DIMENSION = "branch"');
    expect(block('pdu_branch')).toContain('NOUN = "Bank"');
    expect(conf).not.toContain('name = "pdu_outlet"');
    expect(conf).not.toContain('outlet_count');
  });

  it('gives every labelled table in the PDU catalog its dimension', () => {
    const devices = Object.keys(PDU_PROFILES).map((profile) => ({
      ...V2_PDU,
      device_id: profile,
      pdu_profile: profile,
    }));
    const labelled = (key: 'row_label' | 'unit_row'): string[] =>
      Object.values(PDU_PROFILES)
        .flatMap((profile) =>
          profile.tables.filter((table) => table[key] !== undefined).map((t) => `${profile.vendor} ${t.name}`),
        )
        .sort();

    expect(() => unitRowProcessors(devices)).not.toThrow();
    expect(
      unitRowProcessors(devices)
        .map((rule) => `${rule.vendor} ${rule.measurement}`)
        .sort(),
    ).toEqual(labelled('unit_row'));
    expect(
      rowLabelProcessors(devices)
        .map((rule) => `${rule.vendor} ${rule.measurement}`)
        .sort(),
    ).toEqual(labelled('row_label'));
  });

  it('refuses a unit_row table whose dimension is not in DIMENSION_BY_TABLE', () => {
    const apc = PDU_PROFILES['apc'];
    const breaker = { name: 'pdu_breaker', index_as_tag: true, fields: [], unit_row: 'Breaker' };
    const original = apc.tables;
    Object.assign(apc, { tables: [...original, breaker] });
    try {
      expect(() => unitRowProcessors([{ ...V2_PDU, pdu_profile: 'apc' }])).toThrow(/pdu_breaker/);
    } finally {
      Object.assign(apc, { tables: original });
    }
  });

  it('drops a negative reading only on the fields the profile marks unmetered when negative', () => {
    const apc: OwnedDevice = { ...V2_PDU, pdu_profile: 'apc', snmp_community: 'pdu-comm' };
    const rules = unitRowProcessors([apc]);

    expect(rules.map((rule) => [rule.measurement, rule.dimension, rule.noun, rule.drop_when_negative])).toEqual([
      ['pdu_branch', 'branch', 'Bank', []],
      ['pdu_phase', 'phase', 'Phase', ['voltage_volts', 'power_watts', 'power_va', 'power_factor_percent']],
    ]);
    expect(renderOwnedDevicesConf([apc], CONFIG)).toContain(
      'UNMETERED_WHEN_NEGATIVE = ["voltage_volts", "power_watts", "power_va", "power_factor_percent"]',
    );
  });
});

describe('renderOwnedDevicesConf unusable management address', () => {
  const bad: OwnedDevice = { ...V2_PDU, bmc_ip: 'pdu.example.net' };
  beforeEach(() => {
    resetTelegrafRendererForTests();
    vi.mocked(logWarning).mockClear();
  });

  it('warns once per device, and again after the address was usable or the device left', () => {
    renderOwnedDevicesConf([bad], CONFIG);
    renderOwnedDevicesConf([bad], CONFIG);
    expect(logWarning).toHaveBeenCalledTimes(1);

    renderOwnedDevicesConf([V2_PDU], CONFIG);
    renderOwnedDevicesConf([bad], CONFIG);
    expect(logWarning).toHaveBeenCalledTimes(2);

    renderOwnedDevicesConf([], CONFIG);
    renderOwnedDevicesConf([bad], CONFIG);
    expect(logWarning).toHaveBeenCalledTimes(3);
  });
});

describe('SnmpSecretStore', () => {
  const snmpCredentials = vi.fn();
  const make = () => new SnmpSecretStore({ snmpCredentials });

  beforeEach(() => {
    snmpCredentials.mockReset();
    vi.mocked(logWarning).mockClear();
  });

  it('fetches passphrases for v3 PDUs only and serves them under the keys owned.conf references', async () => {
    snmpCredentials.mockResolvedValue({ authPass: 'ap', privPass: 'pp' });
    const store = make();
    await store.refresh([V3_PDU, V2_PDU]);

    expect(snmpCredentials).toHaveBeenCalledExactlyOnceWith('pdu-v3');
    expect(store.readyDeviceIds()).toEqual(['pdu-v3']);
    expect(store.secrets()).toEqual({
      [snmpSecretKey('pdu-v3', 'auth')]: 'ap',
      [snmpSecretKey('pdu-v3', 'priv')]: 'pp',
    });
  });

  it('keeps the last good passphrases when a refetch fails so a zone controller hiccup does not drop the PDU', async () => {
    snmpCredentials.mockResolvedValueOnce({ authPass: 'ap', privPass: 'pp' }).mockResolvedValueOnce(null);
    const store = make();
    await store.refresh([V3_PDU]);
    await store.refresh([{ ...V3_PDU, secrets_rev: 1 }]);

    expect(snmpCredentials).toHaveBeenCalledTimes(2);
    expect(store.readyDeviceIds()).toEqual(['pdu-v3']);
  });

  it('warns on each failed fetch so a v3 device left without passphrases is not silently unpolled', async () => {
    snmpCredentials.mockResolvedValue(null);
    const store = make();
    await store.refresh([V3_PDU]);
    await store.refresh([V3_PDU]);

    expect(store.readyDeviceIds()).toEqual([]);
    expect(logWarning).toHaveBeenCalledTimes(2);
    expect(logWarning).toHaveBeenCalledWith(
      'snmp passphrases unavailable for pdu-v3; rendering no snmp input for it',
      expect.anything(),
    );
  });

  it('holds back an authPriv PDU whose stored passphrases carry no priv until the two sources agree', async () => {
    snmpCredentials.mockResolvedValue({ authPass: 'ap', privPass: null });
    const store = make();
    await store.refresh([V3_PDU]);

    expect(store.readyDeviceIds()).toEqual([]);

    await store.refresh([{ ...V3_PDU, snmp_v3: { user: 'brokkr', auth_protocol: 'SHA256', priv_protocol: null } }]);

    expect(store.readyDeviceIds()).toEqual(['pdu-v3']);
  });

  it('changes the revision when a passphrase rotates, so telegraf reloads the store', async () => {
    snmpCredentials.mockResolvedValueOnce({ authPass: 'old-pass', privPass: null });
    const store = make();
    await store.refresh([V3_PDU]);
    const before = store.revision();
    await store.refresh([V3_PDU]);
    expect(store.revision()).toBe(before);

    snmpCredentials.mockResolvedValueOnce({ authPass: 'new-pass', privPass: null });
    await store.refresh([{ ...V3_PDU, secrets_rev: 1 }]);

    expect(store.revision()).not.toBe(before);
    expect(before).not.toContain('old-pass');
  });

  it('fetches again only when the zone controller reports a change to the device, not on every render', async () => {
    snmpCredentials.mockResolvedValue({ authPass: 'ap', privPass: null });
    const store = make();
    await store.refresh([{ ...V3_PDU, secrets_rev: 1 }]);
    await store.refresh([{ ...V3_PDU, secrets_rev: 1 }]);
    expect(snmpCredentials).toHaveBeenCalledTimes(1);

    await store.refresh([{ ...V3_PDU, secrets_rev: 2 }]);
    expect(snmpCredentials).toHaveBeenCalledTimes(2);
  });

  it('forgets a PDU that leaves the monitored set', async () => {
    snmpCredentials.mockResolvedValue({ authPass: 'ap', privPass: null });
    const store = make();
    await store.refresh([V3_PDU]);
    await store.refresh([]);

    expect(store.secrets()).toEqual({});
  });
});

describe('renderOwnedDevicesConf variable references', () => {
  beforeEach(() => resetTelegrafRendererForTests());

  it('holds no variable reference beyond the ones the renderer writes itself, for devices that pass the descriptor schema', () => {
    const devices = [
      { ...V2_PDU, snmp_community: 'plain-community' },
      V2_PDU,
      V3_PDU,
      { device_id: 'srv-1', kind: 'server', bmc_ip: '10.0.0.20', internal_name: 'srv-1 "a"\\b' },
      { device_id: 'srv-2', kind: 'server', bmc_ip: '10.0.0.21', internal_name: 'srv-${REMOTE_WRITE_PASSWORD}' },
      { ...V2_PDU, device_id: 'pdu-v2b', bmc_ip: '10.0.0.10', snmp_community: '${VAULT_TOKEN}' },
      { ...V3_PDU, device_id: 'pdu-v3b', bmc_ip: '10.0.0.11', snmp_v3: { ...V3_PDU.snmp_v3, user: '${X}' } },
    ].map((d) => targetDeviceSchema.parse(d));
    const conf = renderOwnedDevicesConf(devices, {
      ...CONFIG,
      snmp_v3_ready: ['pdu-v3', 'pdu-v3b'],
      snmp_secrets_revision: 'r1',
    });

    const references = new Set(
      [...conf.replaceAll('$$', '').matchAll(/\$\{([A-Za-z_][^}]*)\}/g)].map((m) => m[1]),
    );
    expect([...references].sort()).toEqual(['BRIDGE_CREDENTIALS_TOKEN', 'PDU_SNMP_COMMUNITY']);
  });

  it('refuses a device name and community with a secret reference before they reach the renderer', () => {
    expect(targetDeviceSchema.safeParse({ ...V2_PDU, internal_name: 'a@{store:secret}' }).success).toBe(false);
    expect(targetDeviceSchema.safeParse({ ...V2_PDU, snmp_community: 'a@{store:secret}' }).success).toBe(false);
  });

  it("renders a dollar sign of a device name, community and user as telegraf's literal escape", () => {
    const devices = [
      { ...V2_PDU, internal_name: 'pdu-${A}', snmp_community: 'pa$sword${X}' },
      { ...V3_PDU, snmp_v3: { ...V3_PDU.snmp_v3, user: 'u$${Y}' } },
    ].map((d) => targetDeviceSchema.parse(d));
    const conf = renderOwnedDevicesConf(devices, { ...CONFIG, snmp_v3_ready: ['pdu-v3'], snmp_secrets_revision: 'r1' });

    expect(conf).toContain('community = "pa$$sword$${X}"');
    expect(conf).toContain('hostname = "pdu-$${A}"');
    expect(conf).toContain('sec_name = "u$$$${Y}"');
  });

  it('leaves the shared PDU community default for telegraf to expand', () => {
    const conf = renderOwnedDevicesConf([targetDeviceSchema.parse(V2_PDU)], CONFIG);

    expect(conf).toContain('community = "${PDU_SNMP_COMMUNITY}"');
    expect(conf).not.toContain('$${PDU_SNMP_COMMUNITY}');
  });
});
