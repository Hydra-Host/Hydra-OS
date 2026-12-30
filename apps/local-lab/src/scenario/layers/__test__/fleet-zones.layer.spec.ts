import { describe, expect, it, vi } from 'vitest';

import {
  type ApplyPlan,
  type FleetConfig,
  FleetConfigSchema,
  type FleetNode,
  FleetNodeSchema,
  type ZonesConfig,
  type ZoneWrite,
} from '../../../contract';
import type { FleetTopologyService } from '../../../fleet/fleet-topology.service';
import type { ZonesService } from '../../../zones/zones.service';
import { BundleError } from '../../bundle/bundle-codec';
import type { LayerApplyContext } from '../baseline-layer';
import { FleetDocSchema, type FleetPort, FleetLayer, TopologyFleetPort } from '../fleet.layer';
import { type ZonePort, ServiceZonePort, ZonesLayer } from '../zones.layer';

const node = (i: number, extra: Partial<FleetNode> = {}): FleetNode =>
  FleetNodeSchema.parse({
    name: `sim-s3-n${i}`,
    zone: 'sim-zone1',
    ipmi_mac: `52:54:00:00:01:0${i}`,
    data_mac: `52:54:00:00:02:0${i}`,
    cpus: 2,
    memory_mb: 4096,
    disk_gb: 40,
    arch: null,
    disks: [],
    passthrough: [],
    nics: [],
    data_mtu: null,
    network_type: null,
    ip: null,
    bmc_ip: null,
    bmc: null,
    ...extra,
  });

const KEEPS_DISKS: ApplyPlan = { fallbackFullRebuild: false, reason: null, dataLoss: false, etaSec: 30, items: [] };

const fleetConfig = (): FleetConfig =>
  FleetConfigSchema.parse({
    source: 'local',
    planes: { vm: true, baremetal: false },
    baremetal: { nics: [], arch: 'amd64', nodes: [] },
    bakedChainUrl: null,
    nodes: [],
    zones: ['sim-zone1'],
    network: {
      name: 'hydraos-net',
      cidr: '192.168.200.0/24',
      bmcCidr: '192.168.105.0/24',
      domain: 'sim.local',
      dhcp: false,
      renderedNetplan: false,
    },
    tombstones: [],
    bmcDefaults: { username: '', password: '' },
    defaults: { cpus: null, memory_mb: null, disk_gb: null, arch: null },
  });

const zonesConfig = (): ZonesConfig => ({
  seeded: true,
  zones: [],
  capacity: { used: 0, total: 25 },
  reservedNames: [],
  reconcile: [],
  hubReadError: null,
});

function fleetPort(
  nodes: FleetNode[],
  plan: ApplyPlan = KEEPS_DISKS,
): FleetPort & { written: FleetNode[][]; previewed: FleetNode[][]; owners: string[] } {
  const written: FleetNode[][] = [];
  const previewed: FleetNode[][] = [];
  const owners: string[] = [];
  return {
    written,
    previewed,
    owners,
    read: async () => nodes,
    write: async (next, owner) => {
      written.push(next);
      owners.push(owner);
      nodes.splice(0, nodes.length, ...next);
    },
    preview: async (next) => {
      previewed.push(next);
      return plan;
    },
  };
}

const resized = (index: number, extra: Record<string, unknown> = {}) => ({
  apiVersion: 'hydraos.scenario/v1',
  kind: 'Fleet',
  nodes: [
    {
      index,
      zone: 'sim-zone1',
      cpus: 4,
      memory_mb: 8192,
      disk_gb: 80,
      arch: null,
      disks: [],
      data_mtu: null,
      network_type: null,
      ...extra,
    },
  ],
});

const ctx = (ops: string[], extra: Partial<LayerApplyContext> = {}): LayerApplyContext => ({
  scenarioRunId: 'r',
  bundle: { id: 'unit', digest: 'd' },
  reset: 'soft',
  allowDataLoss: true,
  baseline: {},
  emit: () => undefined,
  runStackOp: async (opId) => {
    ops.push(opId);
  },
  recordRun: () => undefined,
  applyAction: async () => undefined,
  ...extra,
});

describe('FleetLayer', () => {
  it('patches sizes by index, keeps identity and runs fleet-apply', async () => {
    const port = fleetPort([node(0), node(1)]);
    const layer = new FleetLayer(port);
    const desired = resized(1);
    const ops: string[] = [];
    await layer.apply(desired, ctx(ops));
    expect(port.written[0]?.[1]).toMatchObject({ name: 'sim-s3-n1', data_mac: '52:54:00:00:02:01', cpus: 4, disk_gb: 80 });
    expect(ops).toEqual(['fleet-apply']);
    await expect(layer.verify(desired)).resolves.toEqual([]);
  });

  it('lists every node field a capture leaves out, each one a field of the node schema', async () => {
    const capture = await new FleetLayer(fleetPort([node(0)])).capture();
    const left = /^nodes\[\]\.\{(.+)\}$/.exec(capture.excluded[0]?.path ?? '')?.[1]?.split(',') ?? [];
    const kept = Object.keys(FleetDocSchema.parse(capture.doc).nodes[0] ?? {}).filter((key) => key !== 'index');
    expect(capture.excluded).toHaveLength(1);
    expect([...left, ...kept].sort()).toEqual([...FleetNodeSchema.keyof().options].sort());
  });

  it('writes the fleet as the scenario run that applies the layer', async () => {
    const port = fleetPort([node(0), node(1)]);
    await new FleetLayer(port).apply(resized(1), ctx([]));
    expect(port.owners).toEqual(['r']);
  });

  it('saves the fleet through the topology service as the scenario run that writes it', async () => {
    const putConfig = vi.fn<FleetTopologyService['putConfig']>(async () => []);
    const port = new TopologyFleetPort({
      getConfig: async () => fleetConfig(),
      putConfig,
      previewPlan: async () => KEEPS_DISKS,
    });
    await port.write([node(0)], 'r');
    expect(putConfig).toHaveBeenCalledWith(expect.objectContaining({ nodes: [node(0)] }), 'r');
  });

  it('asks the fleet planner about the merged nodes and takes its data loss', async () => {
    const port = fleetPort([node(0), node(1)], { ...KEEPS_DISKS, dataLoss: true });
    const change = await new FleetLayer(port).plan(resized(1));
    expect(change?.dataLoss).toBe(true);
    expect(port.previewed[0]?.[1]).toMatchObject({ name: 'sim-s3-n1', cpus: 4, disk_gb: 80 });
    expect(port.previewed[0]?.[0]).toEqual(node(0));
  });

  it('flags data loss and names the reason when the planner falls back to a full rebuild', async () => {
    const port = fleetPort([node(0), node(1)], {
      ...KEEPS_DISKS,
      fallbackFullRebuild: true,
      reason: 'a node name changed',
    });
    const change = await new FleetLayer(port).plan(resized(1, { disk_gb: 40, cpus: 2, memory_mb: 4096, zone: 'z2' }));
    expect(change?.dataLoss).toBe(true);
    expect(change?.details.at(-1)).toBe('a node name changed');
  });

  it('reports no data loss for a disk size change the planner applies in place', async () => {
    const change = await new FleetLayer(fleetPort([node(0), node(1)])).plan(resized(1));
    expect(change).toMatchObject({ dataLoss: false, hostExec: false });
  });

  it('fails a preflight item naming the node-count knob when the bundle needs more nodes', async () => {
    const items = await new FleetLayer(fleetPort([node(0)])).checks(resized(2));
    expect(items).toEqual([
      {
        id: 'fleet:node-count',
        label: 'fleet node count',
        status: 'fail',
        detail: 'the bundle needs 3 fleet node(s) and this stack has 1',
        fix: { kind: 'text', text: 'set stack.fleetNodeCount to 3' },
      },
    ]);
    await expect(new FleetLayer(fleetPort([node(0), node(1), node(2)])).checks(resized(2))).resolves.toEqual([]);
  });

  it('refuses a fleet or zones document of another apiversion and names the accepted one', async () => {
    const port = fleetPort([node(0), node(1)]);
    const zones = new ZonesLayer(zoneStack([zone('sim-zone1', 0)], [node(0)]).zones, port);
    const v2 = { apiVersion: 'hydraos.scenario/v2' };
    await expect(new FleetLayer(port).plan({ ...resized(1), ...v2 })).rejects.toThrow(BundleError);
    await expect(zones.plan({ ...zonesDoc([zone('sim-zone1', 0)]), ...v2 })).rejects.toThrow(
      'unsupported apiVersion hydraos.scenario/v2 for Zones; this lab accepts hydraos.scenario/v1',
    );
  });

  it('names the node-count knob when the bundle needs more nodes', async () => {
    const layer = new FleetLayer(fleetPort([node(0)]));
    const desired = {
      apiVersion: 'hydraos.scenario/v1',
      kind: 'Fleet',
      nodes: [
        {
          index: 2,
          zone: 'sim-zone1',
          cpus: 2,
          memory_mb: 4096,
          disk_gb: 40,
          arch: null,
          disks: [],
          data_mtu: null,
          network_type: null,
        },
      ],
    };
    await expect(layer.apply(desired, ctx([]))).rejects.toThrow('stack.fleetNodeCount');
  });
});

describe('ZonesLayer', () => {
  it('maps node zones by index to this stack names and runs zone-seed', async () => {
    let wrote: { zones: ZoneWrite[]; nodeZones: Record<string, string> } | null = null;
    const zonePort: ZonePort = {
      read: async () => [{ name: 'sim-zone1', index: 0, bridges: 1 }],
      write: async (zones, nodeZones) => {
        wrote = { zones, nodeZones };
      },
    };
    const layer = new ZonesLayer(zonePort, fleetPort([node(0), node(1)]));
    const ops: string[] = [];
    const fleetDoc = {
      apiVersion: 'hydraos.scenario/v1',
      kind: 'Fleet',
      nodes: [
        {
          index: 1,
          zone: 'sim-zone2',
          cpus: 2,
          memory_mb: 4096,
          disk_gb: 40,
          arch: null,
          disks: [],
          data_mtu: null,
          network_type: null,
        },
      ],
    };
    const desired = {
      apiVersion: 'hydraos.scenario/v1',
      kind: 'Zones',
      zones: [
        { name: 'sim-zone1', index: 0, bridges: 1 },
        { name: 'sim-zone2', index: 1, bridges: 1 },
      ],
    };
    await layer.apply(desired, ctx(ops, { baseline: { fleet: fleetDoc } }));
    expect(wrote).toEqual({ zones: desired.zones, nodeZones: { 'sim-s3-n0': 'sim-zone1', 'sim-s3-n1': 'sim-zone2' } });
    expect(ops).toEqual(['zone-seed']);
  });

  it('keeps an unpinned node in its current zone while that zone still exists', async () => {
    const stack = zoneStack([zone('sim-zone1', 0), zone('sim-zone2', 1)], [node(0), node(1, { zone: 'sim-zone2' })]);
    const layer = new ZonesLayer(stack.zones, stack.fleet);
    await layer.apply(zonesDoc([zone('sim-zone1', 0), zone('sim-zone2', 1), zone('sim-zone3', 2)]), ctx([]));
    expect(stack.writes.at(-1)).toEqual({ 'sim-s3-n0': 'sim-zone1', 'sim-s3-n1': 'sim-zone2' });
  });

  it('writes the zones as the scenario run that applies or restores the layer', async () => {
    const stack = zoneStack([zone('sim-zone1', 0)], [node(0)]);
    const layer = new ZonesLayer(stack.zones, stack.fleet);
    const snap = await layer.snapshot();
    await layer.apply(zonesDoc([zone('sim-zone1', 0), zone('sim-zone2', 1)]), ctx([]));
    await layer.restore(snap, ctx([], { scenarioRunId: 'r2' }));
    expect(stack.owners).toEqual(['r', 'r2']);
  });

  it('restores a snapshot saved under the brokkr.scenario/v1 tag', async () => {
    const stack = zoneStack([zone('sim-zone1', 0)], [node(0)]);
    const layer = new ZonesLayer(stack.zones, stack.fleet);
    const snap = JSON.parse(
      JSON.stringify(await layer.snapshot()).replace('hydraos.scenario/v1', 'brokkr.scenario/v1'),
    );
    expect(snap.apiVersion).toBe('brokkr.scenario/v1');
    await layer.apply(zonesDoc([zone('sim-zone1', 0), zone('sim-zone2', 1)]), ctx([]));
    await layer.restore(snap, ctx([], { scenarioRunId: 'r2' }));
    expect(stack.owners).toEqual(['r', 'r2']);
  });

  it('saves the zones through the zones service as the scenario run that writes them', async () => {
    const putConfig = vi.fn<ZonesService['putConfig']>(async () => ({
      ok: true,
      plan: { steps: [], fullRebuild: false },
    }));
    const port = new ServiceZonePort({ getConfig: async () => zonesConfig(), putConfig });
    await port.write([zone('sim-zone1', 0)], { 'sim-s3-n0': 'sim-zone1' }, 'r');
    expect(putConfig).toHaveBeenCalledWith(
      { zones: [zone('sim-zone1', 0)], nodeZones: { 'sim-s3-n0': 'sim-zone1' } },
      'r',
    );
  });

  it('moves an unpinned node to the first zone when its zone is removed', async () => {
    const stack = zoneStack([zone('sim-zone1', 0), zone('sim-zone2', 1)], [node(0), node(1, { zone: 'sim-zone2' })]);
    const layer = new ZonesLayer(stack.zones, stack.fleet);
    await layer.apply(zonesDoc([zone('sim-zone1', 0)]), ctx([]));
    expect(stack.writes.at(-1)).toEqual({ 'sim-s3-n0': 'sim-zone1', 'sim-s3-n1': 'sim-zone1' });
  });

  it('restores node zones from its own snapshot, not the bundle fleet document', async () => {
    const stack = zoneStack([zone('sim-zone1', 0), zone('sim-zone2', 1)], [node(0), node(1, { zone: 'sim-zone2' })]);
    const layer = new ZonesLayer(stack.zones, stack.fleet);
    const desired = zonesDoc([zone('sim-zone3', 0)]);
    const snap = await layer.snapshot();
    const fleetDoc = {
      apiVersion: 'hydraos.scenario/v1',
      kind: 'Fleet',
      nodes: [
        {
          index: 1,
          zone: 'sim-zone3',
          cpus: 2,
          memory_mb: 4096,
          disk_gb: 40,
          arch: null,
          disks: [],
          data_mtu: null,
          network_type: null,
        },
      ],
    };
    await layer.apply(desired, ctx([], { baseline: { fleet: fleetDoc } }));
    expect(stack.writes.at(-1)).toEqual({ 'sim-s3-n0': 'sim-zone3', 'sim-s3-n1': 'sim-zone3' });
    const ops: string[] = [];
    await layer.restore(snap, ctx(ops, { baseline: { fleet: fleetDoc } }));
    expect(stack.writes.at(-1)).toEqual({ 'sim-s3-n0': 'sim-zone1', 'sim-s3-n1': 'sim-zone2' });
    expect(ops).toEqual(['zone-seed']);
  });
});

const zone = (name: string, index: number): ZoneWrite => ({ name, index, bridges: 1 });
const zonesDoc = (zones: ZoneWrite[]) => ({ apiVersion: 'hydraos.scenario/v1', kind: 'Zones', zones });

function zoneStack(
  initial: ZoneWrite[],
  nodes: FleetNode[],
): { zones: ZonePort; fleet: FleetPort; writes: Record<string, string>[]; owners: string[] } {
  let current = initial;
  const writes: Record<string, string>[] = [];
  const owners: string[] = [];
  return {
    writes,
    owners,
    fleet: fleetPort(nodes),
    zones: {
      read: async () => current,
      write: async (next, nodeZones, owner) => {
        current = next;
        writes.push(nodeZones);
        owners.push(owner);
        nodes.splice(0, nodes.length, ...nodes.map((n) => ({ ...n, zone: nodeZones[n.name] ?? n.zone })));
      },
    },
  };
}
