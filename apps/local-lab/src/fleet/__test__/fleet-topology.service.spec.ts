import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { FleetConfig, FleetNodeEffective } from '@repo/local-lab-contract';
import { FleetTopologyService, MAX_FLEET_NODE_COUNT } from '../fleet-topology.service';

const svc = () => new FleetTopologyService({} as never, {} as never, {} as never, { liveEnv: () => Promise.resolve(null) });

describe('FleetTopologyService.bakedChainUrl — D3 bake-stamp read', () => {
  const SAVED = process.env.LOCAL_IPXE_BUILDS_DIR;
  let dir: string;

  const bakedChainUrl = (svc: FleetTopologyService): string | null =>
    (svc as unknown as { bakedChainUrl(): string | null }).bakedChainUrl();

  const writeStamp = (contents: string): void => writeFileSync(join(dir, '.chain-stamp.json'), contents);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lab-chainstamp-'));
    process.env.LOCAL_IPXE_BUILDS_DIR = dir;
  });
  afterEach(() => {
    if (SAVED === undefined) delete process.env.LOCAL_IPXE_BUILDS_DIR;
    else process.env.LOCAL_IPXE_BUILDS_DIR = SAVED;
  });

  it('returns chain_base_url from a valid stamp', () => {
    writeStamp(JSON.stringify({ chain_base_url: 'http://198.51.100.14:8000', built_at: 1 }));
    expect(bakedChainUrl(svc())).toBe('http://198.51.100.14:8000');
  });

  it('returns null when the stamp file is missing', () => {
    expect(bakedChainUrl(svc())).toBeNull();
  });

  it('returns null on corrupt JSON', () => {
    writeStamp('{ not json');
    expect(bakedChainUrl(svc())).toBeNull();
  });

  it('returns null when chain_base_url is not a string', () => {
    writeStamp(JSON.stringify({ chain_base_url: 42 }));
    expect(bakedChainUrl(svc())).toBeNull();
  });

  it('returns null when chain_base_url is absent', () => {
    writeStamp(JSON.stringify({ built_at: 1 }));
    expect(bakedChainUrl(svc())).toBeNull();
  });
});

describe('FleetTopologyService.isIpxeBakedFor — bake completeness', () => {
  const SAVED = process.env.LOCAL_IPXE_BUILDS_DIR;
  const CHAIN = 'http://198.51.100.14:8000';
  let dir: string;

  const writeStamp = (url: string): void =>
    writeFileSync(join(dir, '.chain-stamp.json'), JSON.stringify({ chain_base_url: url }));
  const writeBinaries = (arches: string[]): void => {
    for (const arch of arches) {
      mkdirSync(join(dir, arch), { recursive: true });
      writeFileSync(join(dir, arch, 'snponly.efi'), 'efi');
    }
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lab-ipxe-builds-'));
    process.env.LOCAL_IPXE_BUILDS_DIR = dir;
  });
  afterEach(() => {
    if (SAVED === undefined) delete process.env.LOCAL_IPXE_BUILDS_DIR;
    else process.env.LOCAL_IPXE_BUILDS_DIR = SAVED;
  });

  it('is baked when every arch binary exists and the stamp names the chain url', () => {
    writeBinaries(['amd64', 'arm64']);
    writeStamp(CHAIN);
    expect(svc().isIpxeBakedFor(CHAIN)).toBe(true);
  });

  it('is not baked when one arch binary is missing', () => {
    writeBinaries(['amd64']);
    writeStamp(CHAIN);
    expect(svc().isIpxeBakedFor(CHAIN)).toBe(false);
  });

  it('is not baked when the stamp names another chain url', () => {
    writeBinaries(['amd64', 'arm64']);
    writeStamp('http://198.51.100.99:8000');
    expect(svc().isIpxeBakedFor(CHAIN)).toBe(false);
  });

  it('is not baked when the stamp is missing', () => {
    writeBinaries(['amd64', 'arm64']);
    expect(svc().isIpxeBakedFor(CHAIN)).toBe(false);
  });
});

describe('FleetTopologyService.hostFacts — host-info shape', () => {
  const hostFacts = () =>
    new FleetTopologyService(
      {} as never,
      { fleetConfig: () => ({ network: { cidr: '192.168.200.0/24' }, defaults: {}, nodes: {} }) } as never,
      {} as never,
      { liveEnv: () => Promise.resolve(null) },
    ).hostFacts();

  it('exposes exactly os, arch and passthrough support, with no lan ip', () => {
    expect(Object.keys(hostFacts()).sort()).toEqual(['arch', 'os', 'passthroughSupported']);
  });

  it('omits the lan ip field entirely', () => {
    expect(hostFacts()).not.toHaveProperty('lanIp');
  });
});

describe('FleetTopologyService.addSeededNodesConfig — names and counts by seed mode', () => {
  const node = (name: string, octet: number, over: Partial<FleetNodeEffective> = {}): FleetNodeEffective => ({
    name,
    zone: 'sim-zone',
    ipmi_mac: `52:54:00:bc:00:${octet.toString(16).padStart(2, '0')}`,
    data_mac: `52:54:00:da:00:${octet.toString(16).padStart(2, '0')}`,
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
    effective_ip: null,
    effective_bmc_ip: null,
    effective_cpus: 2,
    effective_memory_mb: 2048,
    effective_disk_gb: 40,
    ...over,
  });
  const config = (nodes: FleetNodeEffective[]): FleetConfig => ({
    source: 'default',
    planes: { vm: true, baremetal: false },
    baremetal: { nics: [], arch: 'amd64', nodes: [] },
    bakedChainUrl: null,
    nodes,
    zones: ['sim-zone'],
    network: {
      name: 'hydraos-net',
      cidr: '192.168.200.0/24',
      bmcCidr: '192.168.105.0/24',
      domain: 'sim.local',
      dhcp: false,
      renderedNetplan: false,
    },
    tombstones: [],
    bmcDefaults: { username: 'admin', password: 'admin' },
    defaults: { cpus: null, memory_mb: null, disk_gb: null, arch: null },
  });
  const service = (nodes: FleetNodeEffective[], slot = 0) => {
    const s = new FleetTopologyService({} as never, { slot: () => slot } as never, {} as never, {
      liveEnv: () => Promise.resolve(null),
    });
    vi.spyOn(s, 'getConfig').mockResolvedValue(config(nodes));
    const put = vi.spyOn(s, 'putConfig').mockResolvedValue([]);
    return { s, put };
  };

  it('names discoverable nodes disc-N, writes seed none and counts only that mode as existing', async () => {
    const { s, put } = service([node('gpu-1', 1), node('onb-1', 2, { seed: 'commissioning' })]);

    expect(await s.addSeededNodesConfig('none')).toEqual({ added: ['disc-1', 'disc-2'], existing: 0, renamed: [] });

    const written = put.mock.calls[0][0].nodes;
    expect(written.slice(-2).map((n) => [n.name, n.seed, n.seed_as_server])).toEqual([
      ['disc-1', 'none', undefined],
      ['disc-2', 'none', undefined],
    ]);
    expect(written.slice(-2).map((n) => n.ipmi_mac)).toEqual(['52:54:00:bc:00:03', '52:54:00:bc:00:04']);
  });

  it('counts the deprecated alias as a commissioning node and is a no-op at two', async () => {
    const { s, put } = service([
      node('onb-1', 1, { seed_as_server: false }),
      node('onb-2', 2, { seed: 'commissioning' }),
    ]);

    expect(await s.addSeededNodesConfig('commissioning')).toEqual({ added: [], existing: 2, renamed: [] });
    expect(put).not.toHaveBeenCalled();
  });

  it('does not count commissioning nodes toward the discoverable quota', async () => {
    const { s } = service([node('onb-1', 1, { seed: 'commissioning' }), node('onb-2', 2, { seed: 'commissioning' })]);

    expect((await s.addSeededNodesConfig('none')).added).toEqual(['disc-1', 'disc-2']);
  });

  const slotted = (name: string, octet: number, over: Partial<FleetNodeEffective> = {}): FleetNodeEffective =>
    node(name, octet, {
      ipmi_mac: `52:54:00:bc:03:${octet.toString(16).padStart(2, '0')}`,
      data_mac: `52:54:00:da:03:${octet.toString(16).padStart(2, '0')}`,
      ...over,
    });

  it('names appended nodes and their MACs after the stack slot on a slotted stack', async () => {
    const { s, put } = service([slotted('s3-cpu-1', 1)], 3);

    expect((await s.addSeededNodesConfig('commissioning')).added).toEqual(['s3-onb-1', 's3-onb-2']);

    const written = put.mock.calls[0][0].nodes.slice(-2);
    expect(written.map((n) => n.ipmi_mac)).toEqual(['52:54:00:bc:03:05', '52:54:00:bc:03:06']);
    expect(written[0].data_mac).toBe('52:54:00:da:03:05');
  });

  it('keeps appended octets above every base node a fleetNodeCount raise can render', async () => {
    const { s, put } = service([slotted('s3-cpu-1', 1)], 3);

    await s.addSeededNodesConfig('commissioning');

    const octets = put.mock.calls[0][0].nodes.slice(-2).map((n) => parseInt(n.ipmi_mac.split(':')[5], 16));
    expect(octets.every((o) => o > MAX_FLEET_NODE_COUNT)).toBe(true);
  });

  it('mirrors the fleetNodeCount bound declared in overrides.nix', () => {
    const nix = readFileSync(
      join(__dirname, '..', '..', '..', '..', '..', 'devenv', 'modules', 'overrides.nix'),
      'utf8',
    );
    const bound = /fleetNodeCount = knob \{\s*type = lib\.types\.ints\.between 0 (\d+);/.exec(nix);
    expect(bound?.[1]).toBe(String(MAX_FLEET_NODE_COUNT));
  });

  it('renames bare legacy commissioning nodes to the slot-scoped name and mac on a slotted stack', async () => {
    const { s, put } = service(
      [
        slotted('s3-cpu-1', 1),
        node('onb-1', 2, { seed: 'commissioning' }),
        node('onb-2', 3, { seed: 'commissioning' }),
      ],
      3,
    );

    expect(await s.addSeededNodesConfig('commissioning')).toEqual({
      added: [],
      existing: 2,
      renamed: [
        { from: 'onb-1', to: 's3-onb-1' },
        { from: 'onb-2', to: 's3-onb-2' },
      ],
    });
    expect(put).toHaveBeenCalledTimes(1);
    const written = put.mock.calls[0][0].nodes;
    expect(written.map((n) => n.name)).toEqual(['s3-cpu-1', 's3-onb-1', 's3-onb-2']);
    expect(written.slice(-2).map((n) => n.ipmi_mac)).toEqual(['52:54:00:bc:03:02', '52:54:00:bc:03:03']);
    expect(written.slice(-2).map((n) => n.data_mac)).toEqual(['52:54:00:da:03:02', '52:54:00:da:03:03']);
  });

  it('keeps a legacy node unrenamed when its slot-scoped name is taken', async () => {
    const { s, put } = service(
      [
        slotted('s3-cpu-1', 1),
        slotted('s3-onb-1', 2, { seed: 'commissioning' }),
        node('onb-1', 3, { seed: 'commissioning' }),
      ],
      3,
    );

    expect(await s.addSeededNodesConfig('commissioning')).toEqual({ added: [], existing: 2, renamed: [] });
    expect(put).not.toHaveBeenCalled();
  });

  it('keeps a legacy node unrenamed when its slot-scoped MAC belongs to a base node', async () => {
    const { s, put } = service(
      [slotted('s3-cpu-1', 1), slotted('s3-cpu-2', 2), node('onb-1', 2, { seed: 'commissioning' })],
      3,
    );

    const result = await s.addSeededNodesConfig('commissioning');

    expect(result.renamed).toEqual([]);
    const written = put.mock.calls[0][0].nodes;
    const legacy = written.find((n) => n.name === 'onb-1');
    expect([legacy?.ipmi_mac, legacy?.data_mac]).toEqual(['52:54:00:bc:00:02', '52:54:00:da:00:02']);
    const macs = written.flatMap((n) => [n.ipmi_mac, n.data_mac]);
    expect(new Set(macs).size).toBe(macs.length);
  });

  it('keeps bare legacy names on slot 0', async () => {
    const { s, put } = service(
      [node('cpu-1', 1), node('onb-1', 2, { seed: 'commissioning' }), node('onb-2', 3, { seed: 'commissioning' })],
      0,
    );

    expect((await s.addSeededNodesConfig('commissioning')).renamed).toEqual([]);
    expect(put).not.toHaveBeenCalled();
  });
});
