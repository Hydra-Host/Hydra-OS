import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { FleetNode } from '@repo/local-lab-contract';
import { isRecord } from '@repo/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFile: (...a: unknown[]) => execFileMock(...a),
}));

import { FleetTopologyService } from '../../fleet/fleet-topology.service';
import { desiredFleetSource, engineAnswers } from '../../fleet/__test__/engine-harness';
import { NULL_OP_LEASE_GATE } from '../../runner/op-lease-gate';
import { mergeFleetDraft, renderedRoster, type FleetDraftBase } from '../fleet-draft';
import { OverlayStoreService } from '../overlay-store';
import { RenderedConfigService } from '../rendered-config.service';

const TWO_ZONES = [
  { name: 'core', index: 1, bridges: 1 },
  { name: 'edge', index: 0, bridges: 1 },
];

const STORED_FLEET = {
  network: { name: 'hydraos-net', cidr: '192.168.200.0/24', bmc_cidr: '192.168.105.0/24', domain: 'sim.local' },
  defaults: { memory_mb: 8192, disk_gb: 40 },
  nodes: {
    'cpu-1': { ipmi_mac: '52:54:00:bc:00:01', data_mac: '52:54:00:da:00:01', zone: 'core', index: 0, enable: true },
    'cpu-3': { ipmi_mac: '52:54:00:bc:00:03', data_mac: '52:54:00:da:00:03', zone: 'edge', index: 1, enable: true },
  },
};

const base = (over: Partial<FleetDraftBase> = {}): FleetDraftBase => ({
  fleet: structuredClone(STORED_FLEET),
  zonesMeta: TWO_ZONES,
  baremetal: null,
  ...over,
});

const spec = (zone = '') => ({ ipmi_mac: '52:54:00:bc:00:09', data_mac: '52:54:00:da:00:09', zone });

describe('mergeFleetDraft', () => {
  it('fills an empty zone from the stored node, else the lowest-index zone, and indexes by list position', () => {
    const { fleet } = mergeFleetDraft(base(), {
      nodes: [
        { name: 'cpu-2', spec: spec() },
        { name: 'cpu-1', spec: spec() },
        { name: 'cpu-4', spec: spec('core') },
      ],
      prune: ['cpu-3'],
    });

    expect(fleet.nodes).toEqual({
      'cpu-2': { ...spec(), zone: 'edge', index: 0 },
      'cpu-1': { ...spec(), zone: 'core', index: 1 },
      'cpu-4': { ...spec('core'), index: 2 },
    });
  });

  it('falls back to sim-zone when no zone is declared', () => {
    const { fleet } = mergeFleetDraft(base({ fleet: null, zonesMeta: [] }), { nodes: [{ name: 'cpu-1', spec: spec() }] });
    expect(fleet.nodes['cpu-1'].zone).toBe('sim-zone');
  });

  it('holds a dropped node out as a tombstone and reports it, unless it is pruned', () => {
    const kept = mergeFleetDraft(base(), { nodes: [{ name: 'cpu-1', spec: spec() }] });
    expect(kept.fleet.nodes['cpu-3']).toEqual({ enable: false, zone: 'edge' });
    expect(kept.rejected).toEqual([{ path: 'fleet.nodes.cpu-3', reason: 'tombstoned' }]);

    const pruned = mergeFleetDraft(base(), { nodes: [{ name: 'cpu-1', spec: spec() }], prune: ['cpu-3'] });
    expect(pruned.fleet.nodes).not.toHaveProperty('cpu-3');
    expect(pruned.rejected).toEqual([]);
  });

  it.each([
    ['both set', { username: 'admin', password: 'secret' }, { username: 'admin', password: 'secret' }],
    ['a blank password', { username: 'admin', password: '' }, undefined],
    ['a blank username', { username: '', password: 'secret' }, undefined],
  ])('stores the bmc defaults only with %s', (_label, bmcDefaults, stored) => {
    const { fleet } = mergeFleetDraft(base(), { nodes: [], bmcDefaults });
    expect(fleet.defaults.bmc).toEqual(stored);
  });

  it('clears a null default, sets a value and leaves the defaults alone when the draft omits them', () => {
    const cleared = mergeFleetDraft(base(), {
      nodes: [],
      defaults: { cpus: 4, memory_mb: null, disk_gb: 40, arch: null },
    });
    expect(cleared.fleet.defaults).toEqual({ cpus: 4, disk_gb: 40 });
    expect(mergeFleetDraft(base(), { nodes: [] }).fleet.defaults).toEqual(STORED_FLEET.defaults);
  });

  it('lays the draft network over the stored one', () => {
    const { fleet } = mergeFleetDraft(base(), { nodes: [], network: { cidr: '10.20.0.0/24', dhcp: true } });
    expect(fleet.network).toEqual({ ...STORED_FLEET.network, cidr: '10.20.0.0/24', dhcp: true });
  });

  it('replaces the bare-metal plane only when the draft carries one', () => {
    const stored = { nics: ['eth0'], arch: 'amd64', nodes: { 'metal-1': { bmc_ip: '10.0.0.5' } } };
    expect(mergeFleetDraft(base({ baremetal: stored }), { nodes: [] }).baremetal).toBe(stored);
    const metal = { name: 'metal-2', spec: { bmc_ip: '10.0.0.6' } };
    const replaced = mergeFleetDraft(base({ baremetal: stored }), {
      nodes: [],
      baremetal: { nics: ['enp35s0'], arch: 'arm64', nodes: [metal] },
    });
    expect(replaced.baremetal).toEqual({
      nics: ['enp35s0'],
      arch: 'arm64',
      nodes: { 'metal-2': { bmc_ip: '10.0.0.6', index: 0 } },
    });
  });
});

describe('renderedRoster', () => {
  it('lists enabled entries by zone index, then node index, without the control fields', () => {
    const roster = {
      a: { zone: 'core', index: 0 },
      b: { zone: 'edge', index: 2 },
      c: { zone: 'edge', index: 1, enable: true },
      d: { zone: 'edge', enable: false },
    };
    expect(renderedRoster(roster, TWO_ZONES)).toEqual([
      { name: 'c', zone: 'edge' },
      { name: 'b', zone: 'edge' },
      { name: 'a', zone: 'core' },
    ]);
  });

  it('orders by index alone when no zones are given', () => {
    expect(renderedRoster({ b: { index: 1 }, a: { index: 0 } }).map((n) => n.name)).toEqual(['a', 'b']);
  });
});

describe('the save gate and the overlay writer lay a draft over the fleet the same way', () => {
  const vmNode = (name: string, mac: string): FleetNode => ({
    name,
    zone: '',
    ipmi_mac: `52:54:00:bc:00:${mac}`,
    data_mac: `52:54:00:da:00:${mac}`,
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
    console_port: null,
  });

  beforeEach(() => {
    vi.stubEnv('DEVENV_ROOT', mkdtempSync(join(tmpdir(), 'lab-fleet-draft-root-')));
    vi.stubEnv('DEVENV_STATE', mkdtempSync(join(tmpdir(), 'lab-fleet-draft-state-')));
    execFileMock.mockReset();
  });

  afterEach(() => vi.unstubAllEnvs());

  const seededStore = (): OverlayStoreService => {
    const store = new OverlayStoreService(new RenderedConfigService({} as never), NULL_OP_LEASE_GATE);
    Object.assign(store, {
      mirror: {
        seeded: true,
        hub: {},
        spoke: {},
        counts: { hub: 1, spoke: 1 },
        identity: {
          pg: { user: 'u', password: 'p', db: 'd' },
          orgId: 'org',
          redis: { password: 'p' },
          mailpit: { password: 'p' },
        },
        osLayerCache: { originHost: '', resolvers: '' },
        lan: { mode: 'loopback', bindAddress: '', publicHost: '', datastoreAuth: true, expose: false },
        telemetry: { enable: false },
        catalog: [],
        provenance: [],
        values: [],
        envPins: {},
        portKeys: { editable: [], readOnly: [] },
        ports: {},
        portDefaults: {},
        observabilityPorts: {},
        bridges: [],
        fleet: structuredClone(STORED_FLEET),
        fleetNetworkBase: {},
        fleetOwned: true,
        baremetal: null,
        baremetalOwned: false,
        zonesMeta: TWO_ZONES,
        zoneCapacity: 25,
        zoneFiles: {},
        zoneTombstones: [],
        options: {},
        fleetNodeFiles: {},
      },
    });
    return store;
  };

  it('stores and dry-runs the same document for a draft with empty zones, bmc defaults and a cleared default', async () => {
    const seen: Record<string, unknown>[] = [];
    execFileMock.mockImplementation(engineAnswers(seen));
    const store = seededStore();
    const rendered = {
      renderDesiredFleetYaml: () => Promise.resolve(desiredFleetSource({ network: {}, defaults: {}, nodes: [] })),
    };
    const svc = new FleetTopologyService({ repoRoot: '/repo' } as never, store, rendered as never, {
      liveEnv: () => Promise.resolve(null),
    });

    await svc.putConfig({
      nodes: [vmNode('cpu-2', '02'), vmNode('cpu-1', '01')],
      bmcDefaults: { username: 'admin', password: 'secret' },
      defaults: { cpus: 4, memory_mb: null, disk_gb: null, arch: null },
      baremetal: { nics: [], arch: 'amd64', bmcDefaults: { username: '', password: '' }, nodes: [] },
    });

    const stored = store.fleetConfig();
    const [doc] = seen;
    expect(stored).not.toBeNull();
    if (!stored || !Array.isArray(doc.nodes)) throw new Error('expected a stored fleet and a dry-run node list');
    expect(doc.nodes).toEqual(renderedRoster(stored.nodes, store.zonesMeta()));
    expect(doc.nodes.map((n: unknown) => (isRecord(n) ? [n.name, n.zone] : n))).toEqual([
      ['cpu-2', 'edge'],
      ['cpu-1', 'core'],
    ]);
    expect(doc.defaults).toEqual(stored.defaults);
    expect(doc.defaults).toEqual({ cpus: 4, bmc: { username: 'admin', password: 'secret' } });
    expect(doc.network).toEqual(stored.network);
  });
});
