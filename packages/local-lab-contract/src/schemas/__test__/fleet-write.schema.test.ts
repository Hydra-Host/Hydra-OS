import { isAppRoute } from '@ts-rest/core';
import { REDACTED } from '@repo/utils';
import { describe, expect, it } from 'vitest';

import { contract } from '../../index';
import { FleetConfigWriteSchema, FleetDefaultsSchema, FleetNetworkSchema, FleetNodeSchema } from '../fleet';

const node = (over: Record<string, unknown> = {}) => ({
  name: 'cpu-1',
  zone: 'sim-zone',
  ipmi_mac: '52:54:00:bc:00:01',
  data_mac: '52:54:00:da:00:01',
  cpus: null,
  memory_mb: null,
  disk_gb: null,
  arch: null,
  disks: [],
  passthrough: [],
  nics: [],
  data_mtu: null,
  network_type: null,
  ip: null,
  bmc_ip: null,
  bmc: null,
  ...over,
});

const metal = (over: Record<string, unknown> = {}) => ({
  name: 'metal-1',
  bmc_ip: '192.168.1.50',
  bmc_mac: 'aa:bb:cc:dd:ee:01',
  pxe_mac: 'aa:bb:cc:dd:ee:02',
  arch: null,
  system_id: null,
  bmc_user: null,
  bmc_pass: null,
  ...over,
});

const network = (over: Record<string, unknown> = {}) => ({
  name: 'hydraos-net',
  cidr: '192.168.200.0/24',
  bmcCidr: '192.168.105.0/24',
  domain: 'sim.local',
  dhcp: false,
  renderedNetplan: false,
  ...over,
});

const defaults = (over: Record<string, unknown> = {}) => ({
  cpus: null,
  memory_mb: null,
  disk_gb: null,
  arch: null,
  ...over,
});

const body = (over: Record<string, unknown> = {}) => ({
  nodes: [node()],
  baremetal: { nics: [], arch: 'amd64', bmcDefaults: { username: '', password: '' }, nodes: [] },
  ...over,
});

const baremetal = (nodes: ReturnType<typeof metal>[], bmcDefaults = { username: '', password: '' }) => ({
  nics: ['enp35s0'],
  arch: 'amd64',
  bmcDefaults,
  nodes,
});

const REAL_BMC_PASS = 'Tr0ub4dor&3 "quoted" $HOME;`id`|<>{}[]!#%^*()~+=';

const refusedPaths = (input: unknown): (string | number)[][] => {
  const parsed = FleetConfigWriteSchema.safeParse(input);
  if (parsed.success) return [];
  return parsed.error.issues.map((i) => i.path);
};

describe('FleetConfigWriteSchema refuses what the engine refuses, naming the field', () => {
  it.each<[string, Record<string, unknown>, (string | number)[]]>([
    ['a node name with a space', { nodes: [node({ name: 'cpu 1' })] }, ['nodes', 0, 'name']],
    ['a 65-character node name', { nodes: [node({ name: 'a'.repeat(65) })] }, ['nodes', 0, 'name']],
    ['a malformed data MAC', { nodes: [node({ data_mac: 'zz:zz' })] }, ['nodes', 0, 'data_mac']],
    ['a malformed ipmi MAC', { nodes: [node({ ipmi_mac: '52:54:00:bc:00' })] }, ['nodes', 0, 'ipmi_mac']],
    [
      'a malformed extra NIC MAC',
      { nodes: [node({ nics: [{ mac: 'nope', model: 'virtio', mtu: null, link: 'up' }] })] },
      ['nodes', 0, 'nics', 0, 'mac'],
    ],
    [
      'a node BMC password with a quote',
      { nodes: [node({ bmc: { username: 'admin', password: 'pa"ss' } })] },
      ['nodes', 0, 'bmc', 'password'],
    ],
    ['a default BMC username with a space', { bmcDefaults: { username: 'ad min', password: 'x' } }, ['bmcDefaults', 'username']],
    ['a default BMC password with a symbol', { bmcDefaults: { username: 'admin', password: 'p@ss' } }, ['bmcDefaults', 'password']],
    [
      'a data cidr overlapping the BMC cidr',
      { network: network({ cidr: '10.0.0.0/8', bmcCidr: '10.1.0.0/24' }) },
      ['network', 'cidr'],
    ],
    ['a data cidr too small to hold a node', { network: network({ cidr: '10.0.0.0/31' }) }, ['network', 'cidr']],
    ['a BMC cidr that does not parse', { network: network({ bmcCidr: '192.168.105.0' }) }, ['network', 'bmcCidr']],
    ['a node asking for 257 vCPUs', { nodes: [node({ cpus: 257 })] }, ['nodes', 0, 'cpus']],
    ['a node asking for more than 1 TiB of RAM', { nodes: [node({ memory_mb: 1048577 })] }, ['nodes', 0, 'memory_mb']],
    ['a default OS disk over 4096 GB', { defaults: defaults({ disk_gb: 4097 }) }, ['defaults', 'disk_gb']],
    ['a default of 257 vCPUs', { defaults: defaults({ cpus: 257 }) }, ['defaults', 'cpus']],
    [
      'a seed contradicting its deprecated alias',
      { nodes: [node({ seed: 'commissioning', seed_as_server: true })] },
      ['nodes', 0, 'seed'],
    ],
    ['a bare-metal name with a slash', { baremetal: baremetal([metal({ name: 'metal/1' })]) }, ['baremetal', 'nodes', 0, 'name']],
    ['a malformed bare-metal PXE MAC', { baremetal: baremetal([metal({ pxe_mac: 'nope' })]) }, ['baremetal', 'nodes', 0, 'pxe_mac']],
  ])('refuses %s', (_label, over, path) => {
    expect(refusedPaths(body(over))).toContainEqual(path);
  });
});

describe('FleetConfigWriteSchema accepts what the engine accepts', () => {
  it('accepts a full body at the caps', () => {
    const at = { cpus: 256, memory_mb: 1048576, disk_gb: 4096 };
    expect(
      refusedPaths(
        body({
          nodes: [node({ ...at, seed: 'server', seed_as_server: true, bmc: { username: 'admin', password: 'a.b_c-1' } })],
          defaults: defaults({ ...at, arch: 'arm64' }),
          bmcDefaults: { username: 'admin', password: 'admin' },
          network: network({ cidr: '10.0.0.0/28' }),
          baremetal: baremetal([metal({ bmc_user: 'root', bmc_pass: 'calvin' })], { username: 'root', password: 'x' }),
        }),
      ),
    ).toEqual([]);
  });

  it('lets a masked password round-trip, but not a masked username', () => {
    expect(refusedPaths(body({ bmcDefaults: { username: 'admin', password: REDACTED } }))).toEqual([]);
    expect(refusedPaths(body({ nodes: [node({ bmc: { username: 'admin', password: REDACTED } })] }))).toEqual([]);
    expect(refusedPaths(body({ bmcDefaults: { username: REDACTED, password: 'x' } }))).toContainEqual([
      'bmcDefaults',
      'username',
    ]);
  });

  it('reads a blank credential as unset', () => {
    expect(refusedPaths(body({ bmcDefaults: { username: '', password: '' } }))).toEqual([]);
    expect(refusedPaths(body({ nodes: [node({ bmc: { username: '', password: '' } })] }))).toEqual([]);
    expect(refusedPaths(body({ baremetal: baremetal([metal({ bmc_user: '', bmc_pass: '' })]) }))).toEqual([]);
  });

  it('holds a real-BMC credential to no lan.conf charset or length rule', () => {
    expect(REAL_BMC_PASS.length).toBeGreaterThan(40);
    const creds = { username: 'DOMAIN\\ops admin', password: REAL_BMC_PASS };
    expect(
      refusedPaths(
        body({
          baremetal: baremetal([metal({ bmc_user: creds.username, bmc_pass: creds.password })], creds),
        }),
      ),
    ).toEqual([]);
  });

  it('lets a masked password through on the bare-metal plane too', () => {
    const masked = { username: 'root', password: REDACTED };
    expect(refusedPaths(body({ baremetal: baremetal([metal({ bmc_user: 'root', bmc_pass: REDACTED })], masked) }))).toEqual(
      [],
    );
  });

  it('is the putFleetConfig body', () => {
    const route = contract.putFleetConfig;
    if (!isAppRoute(route)) throw new Error('putFleetConfig not a route');
    expect(route.body).toBe(FleetConfigWriteSchema);
  });
});

describe('the read schemas stay lenient', () => {
  it('still parses a saved node, default and network the write schema refuses', () => {
    expect(FleetNodeSchema.parse(node({ name: 'cpu 1', cpus: 257 })).name).toBe('cpu 1');
    expect(FleetDefaultsSchema.parse(defaults({ cpus: 257 })).cpus).toBe(257);
    expect(FleetNetworkSchema.parse(network({ cidr: '10.0.0.0/8', bmcCidr: '10.1.0.0/24' })).cidr).toBe('10.0.0.0/8');
  });
});
