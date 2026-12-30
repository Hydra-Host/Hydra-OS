import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { BadRequestException, Logger, ServiceUnavailableException } from '@nestjs/common';
import type { FleetNetwork, FleetNode, FleetTombstone, RejectedEntry } from '@repo/local-lab-contract';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFile: (...a: unknown[]) => execFileMock(...a),
}));

import { engineRefusal, FleetTopologyService } from '../fleet-topology.service';
import { desiredFleetSource, engineAnswers, engineRefuses } from './engine-harness';

const FLEET_PY = join(__dirname, '..', '..', '..', '..', 'local-sim', 'scripts', 'local', 'fleet.py');

const node = (over: Partial<FleetNode> = {}): FleetNode => ({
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
  console_port: null,
  ...over,
});

const cpu2 = (over: Partial<FleetNode> = {}): FleetNode =>
  node({ name: 'cpu-2', ipmi_mac: '52:54:00:bc:00:02', data_mac: '52:54:00:da:00:02', ...over });

const network = (over: Partial<FleetNetwork> = {}): FleetNetwork => ({
  name: 'hydraos-net',
  cidr: '192.168.200.0/24',
  bmcCidr: '192.168.105.0/24',
  domain: 'sim.local',
  dhcp: false,
  renderedNetplan: false,
  ...over,
});

const SAVED_NETWORK = { name: 'hydraos-net', cidr: '192.168.200.0/24', bmc_cidr: '192.168.105.0/24', domain: 'sim.local' };

const svcFor = (
  tombstones: FleetTombstone[] = [],
  rejections: RejectedEntry[] = [],
  source: string | null = desiredFleetSource({ network: SAVED_NETWORK, defaults: {}, nodes: [] }),
) => {
  const setFleetConfig = vi.fn().mockReturnValue(rejections);
  const overlay = {
    fleetConfig: () => ({
      network: { cidr: '192.168.200.0/24', bmc_cidr: '192.168.105.0/24' },
      defaults: {},
      nodes: {
        'cpu-1': {
          name: 'cpu-1',
          ipmi_mac: '52:54:00:bc:00:01',
          data_mac: '52:54:00:da:00:01',
          zone: 'sim-zone',
          index: 0,
        },
      },
    }),
    setFleetConfig,
    baremetalConfig: () => null,
    fleetZones: () => ['sim-zone'],
    zonesMeta: () => [{ name: 'sim-zone', index: 0, bridges: 1 }],
    fleetTombstones: () => tombstones,
    fleetCustomized: () => true,
  };
  const rendered = { renderDesiredFleetYaml: () => Promise.resolve(source) };
  const svc = new FleetTopologyService({ repoRoot: '/repo' } as never, overlay as never, rendered as never, { liveEnv: () => Promise.resolve(null) });
  return { svc, setFleetConfig };
};

const emptyBaremetal = { nics: [], arch: 'amd64' as const, bmcDefaults: { username: '', password: '' }, nodes: [] };

const put = (svc: FleetTopologyService, over: { nodes?: FleetNode[]; network?: FleetNetwork; prune?: string[] } = {}) =>
  svc.putConfig({
    nodes: over.nodes ?? [node()],
    network: over.network,
    prune: over.prune,
    baremetal: emptyBaremetal,
  });

beforeEach(() => {
  execFileMock.mockReset();
  execFileMock.mockImplementation(engineAnswers());
});

describe('putConfig — the scenario stack lease', () => {
  it('hands the overlay write the scenario run that saves the fleet, so its stack lease admits it', async () => {
    const { svc, setFleetConfig } = svcFor();
    await svc.putConfig({ nodes: [node()], baremetal: emptyBaremetal }, 'sr1');
    expect(setFleetConfig).toHaveBeenCalledWith(expect.objectContaining({ prune: undefined }), 'sr1');
  });
});

describe('putConfig — rendered_netplan', () => {
  it('refuses a multi-zone fleet, naming the cidr the zones share', async () => {
    const { svc, setFleetConfig } = svcFor();
    const nodes = [node(), cpu2({ zone: 'edge' })];
    await expect(put(svc, { nodes, network: network({ renderedNetplan: true }) })).rejects.toThrow(/single-zone/);
    await expect(put(svc, { nodes, network: network({ renderedNetplan: true }) })).rejects.toThrow(
      /192\.168\.200\.0\/24/,
    );
    expect(setFleetConfig).not.toHaveBeenCalled();
  });

  it('refuses it alongside dhcp', async () => {
    const { svc, setFleetConfig } = svcFor();
    await expect(put(svc, { network: network({ renderedNetplan: true, dhcp: true }) })).rejects.toThrow(
      /mutually exclusive/,
    );
    expect(setFleetConfig).not.toHaveBeenCalled();
  });

  it('allows it on a single-zone fleet with dhcp off', async () => {
    const { svc, setFleetConfig } = svcFor();
    await put(svc, { network: network({ renderedNetplan: true }) });
    expect(setFleetConfig).toHaveBeenCalledOnce();
    expect(setFleetConfig.mock.calls[0][0].network).toMatchObject({
      rendered_netplan: true,
      bmc_cidr: '192.168.105.0/24',
    });
  });

  it('checks nothing when rendered_netplan is off', async () => {
    const { svc, setFleetConfig } = svcFor();
    await put(svc, { network: network({ dhcp: true }) });
    expect(setFleetConfig).toHaveBeenCalledOnce();
  });
});

describe('putConfig — pruning a tombstone', () => {
  it('refuses a node another file still declares', async () => {
    const { svc, setFleetConfig } = svcFor([{ name: 'cpu-3', zone: 'sim-zone', baseDeclared: true }]);
    await expect(put(svc, { prune: ['cpu-3'] })).rejects.toThrow(/declared outside this overlay/);
    expect(setFleetConfig).not.toHaveBeenCalled();
  });

  it('refuses a name that is not a tombstone at all', async () => {
    const { svc } = svcFor([{ name: 'cpu-3', zone: 'sim-zone', baseDeclared: false }]);
    await expect(put(svc, { prune: ['cpu-9'] })).rejects.toThrow(/not a removed node/);
  });

  it('passes a prune of an overlay-only node through to the writer', async () => {
    const { svc, setFleetConfig } = svcFor([{ name: 'cpu-3', zone: 'sim-zone', baseDeclared: false }]);
    await put(svc, { prune: ['cpu-3'] });
    expect(setFleetConfig.mock.calls[0][0].prune).toEqual(['cpu-3']);
  });
});

describe('putConfig — arch and network_type', () => {
  it('omits both when the node inherits, rather than pinning what it resolved to', async () => {
    const { svc, setFleetConfig } = svcFor();
    await put(svc);
    const spec = setFleetConfig.mock.calls[0][0].nodes[0].spec;
    expect(spec).not.toHaveProperty('arch');
    expect(spec).not.toHaveProperty('network_type');
  });

  it('writes both when the node pins them', async () => {
    const { svc, setFleetConfig } = svcFor();
    await put(svc, { nodes: [node({ arch: 'arm64', network_type: 'public' })] });
    expect(setFleetConfig.mock.calls[0][0].nodes[0].spec).toMatchObject({ arch: 'arm64', network_type: 'public' });
  });
});

describe('putConfig — the rejected channel', () => {
  it('returns the entries the overlay writer refused to write', async () => {
    const entry: RejectedEntry = { path: 'fleet.nodes.cpu-3', reason: 'tombstoned' };
    const { svc } = svcFor([], [entry]);

    await expect(put(svc)).resolves.toEqual([entry]);
  });

  it('returns an empty list when the overlay writer accepted every key', async () => {
    const { svc } = svcFor();

    await expect(put(svc)).resolves.toEqual([]);
  });
});

describe('putConfig — the engine dry run is the save authority', () => {
  it('hands the engine the submitted network and nodes, not the saved ones', async () => {
    const seen: Record<string, unknown>[] = [];
    execFileMock.mockImplementation(engineAnswers(seen));
    const { svc, setFleetConfig } = svcFor();

    await put(svc, { nodes: [node({ ip: '10.20.0.50' })], network: network({ cidr: '10.20.0.0/24' }) });

    expect(seen).toHaveLength(1);
    expect(seen[0].network).toMatchObject({ cidr: '10.20.0.0/24', bmc_cidr: '192.168.105.0/24' });
    expect(seen[0].nodes).toEqual([expect.objectContaining({ name: 'cpu-1', ip: '10.20.0.50' })]);
    expect(setFleetConfig).toHaveBeenCalledOnce();
  });

  it.each<[string, { nodes?: FleetNode[]; network?: FleetNetwork }, string]>([
    [
      'an override outside the submitted cidr',
      { nodes: [node({ ip: '192.168.200.50' })], network: network({ cidr: '10.20.0.0/24' }) },
      "node 'cpu-1': ip 192.168.200.50 is outside the data network 10.20.0.0/24",
    ],
    [
      "an override equal to another node's derived ip",
      { nodes: [node({ ip: '192.168.200.11' }), cpu2()] },
      "node 'cpu-2': data IP 192.168.200.11 collides with node 'cpu-1'",
    ],
    [
      'an override on the broadcast address',
      { nodes: [node({ ip: '192.168.200.255' })] },
      "node 'cpu-1': ip 192.168.200.255 is reserved (network/gateway/broadcast)",
    ],
    [
      'an override on the network address',
      { nodes: [node({ ip: '192.168.200.0' })] },
      "node 'cpu-1': ip 192.168.200.0 is reserved (network/gateway/broadcast)",
    ],
  ])('refuses %s with the engine reason and writes nothing', async (_label, over, reason) => {
    const seen: Record<string, unknown>[] = [];
    execFileMock.mockImplementation(engineRefuses(reason, seen));
    const { svc, setFleetConfig } = svcFor();

    const refusal = put(svc, over);

    await expect(refusal).rejects.toBeInstanceOf(BadRequestException);
    await expect(refusal).rejects.toThrow(reason);
    expect(seen).toHaveLength(1);
    expect(setFleetConfig).not.toHaveBeenCalled();
  });

});

describe('putConfig — when the current fleet does not render', () => {
  it('saves a valid draft on the contract checks alone and logs the skipped dry run', async () => {
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { svc, setFleetConfig } = svcFor([], [], null);

    await put(svc);

    expect(execFileMock).not.toHaveBeenCalled();
    expect(setFleetConfig).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/without the engine dry run: could not refresh the fleet config/),
    );
    warn.mockRestore();
  });

  it('still refuses a draft its pre-checks refuse', async () => {
    const { svc, setFleetConfig } = svcFor([], [], null);

    await expect(put(svc, { nodes: [node(), node()] })).rejects.toThrow('duplicate node name: cpu-1');
    expect(setFleetConfig).not.toHaveBeenCalled();
  });

  it('runs the engine once the fleet renders again, and the engine refusal blocks the save', async () => {
    execFileMock.mockImplementation(engineRefuses("node 'cpu-1': ip 192.168.200.0 is reserved"));
    const { svc, setFleetConfig } = svcFor();

    await expect(put(svc, { nodes: [node({ ip: '192.168.200.0' })] })).rejects.toThrow(/is reserved/);
    expect(execFileMock).toHaveBeenCalledOnce();
    expect(setFleetConfig).not.toHaveBeenCalled();
  });

  it('keeps answering a plan preview with a 503', async () => {
    const { svc } = svcFor([], [], null);

    await expect(svc.previewPlan({ nodes: [node()] })).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

describe('putConfig — a machine sharing a mac with a vm node', () => {
  it('refuses before the engine runs, naming both', async () => {
    const { svc, setFleetConfig } = svcFor();
    vi.spyOn(svc, 'hostFacts').mockReturnValue({ os: 'linux', arch: 'amd64', passthroughSupported: true });
    const metal = {
      name: 'metal-1',
      bmc_ip: '192.168.1.50',
      bmc_mac: 'aa:bb:cc:dd:ee:01',
      pxe_mac: '52:54:00:DA:00:01',
      arch: null,
      system_id: null,
      bmc_user: null,
      bmc_pass: null,
    };

    await expect(
      svc.putConfig({ nodes: [node()], baremetal: { ...emptyBaremetal, nics: ['enp35s0'], nodes: [metal] } }),
    ).rejects.toThrow('bare-metal machine metal-1 reuses the mac 52:54:00:da:00:01 of vm node cpu-1');
    expect(execFileMock).not.toHaveBeenCalled();
    expect(setFleetConfig).not.toHaveBeenCalled();
  });
});

describe('engineRefusal', () => {
  const exit = (code: number, stdout: string, stderr = '') =>
    Object.assign(new Error(`exit ${code}`), { code, stdout, stderr });

  it('carries the engine reason verbatim as a 400', () => {
    const refusal = engineRefusal(exit(4, '{"error":"nodes.0.name: invalid node name"}\n'));
    expect(refusal).toBeInstanceOf(BadRequestException);
    expect(refusal?.message).toBe('nodes.0.name: invalid node name');
  });

  it('reads the reason off the last stdout line, after any log lines', () => {
    expect(engineRefusal(exit(4, '==> loading\n{"error":"duplicate mac"}\n'))?.message).toBe('duplicate mac');
  });

  it('falls back to a 400 carrying the stderr tail when stdout is not the reason', () => {
    const refusal = engineRefusal(exit(4, 'not json', 'Traceback (most recent call last):\n  ...\nValueError: boom\n'));
    expect(refusal).toBeInstanceOf(BadRequestException);
    expect(refusal?.message).toMatch(/ValueError: boom$/);
  });

  it('leaves every other failure alone', () => {
    expect(engineRefusal(exit(1, '', 'Traceback'))).toBeNull();
    expect(engineRefusal(exit(3, '{"error":"x"}'))).toBeNull();
    expect(engineRefusal(new Error('spawn python ENOENT'))).toBeNull();
    expect(engineRefusal('boom')).toBeNull();
  });

  it('recognizes the exit code fleet.py prints a refused document with', () => {
    const code = readFileSync(FLEET_PY, 'utf8').match(/^INVALID_DOCUMENT_EXIT = (\d+)$/m)?.[1];
    expect(code).toBeDefined();
    expect(engineRefusal(exit(Number(code), '{"error":"x"}'))?.message).toBe('x');
  });
});
