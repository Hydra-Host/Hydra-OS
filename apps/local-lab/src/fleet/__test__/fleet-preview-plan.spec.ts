import { BadRequestException } from '@nestjs/common';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  execFile: (...a: unknown[]) => execFileMock(...a),
}));

import type { FleetNode } from '@repo/local-lab-contract';

import { FleetTopologyService } from '../fleet-topology.service';

const FLEET_YAML = [
  'network: {name: hydraos-net, cidr: 192.168.200.0/24, domain: sim.local, bmc_cidr: 192.168.105.0/24}',
  'defaults: {cpus: 2, memory_mb: 4096, disk_gb: 40, arch: x86_64}',
  'nodes:',
  "  - {name: cpu-1, ipmi_mac: '52:54:00:bc:00:01', data_mac: '52:54:00:da:00:01'}",
  '',
].join('\n');

const REASONS =
  "nodes.0.name: invalid node name 'cpu/1': must match ^[a-zA-Z0-9][a-zA-Z0-9._-]*\\Z\n" +
  "nodes.0.bmc.password: invalid BMC credential: must be 1-32 chars of letters, digits, '.', '_', '-'";

const draftNode: FleetNode = {
  name: 'cpu/1',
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
  bmc: { username: 'admin', password: 'bad;pw' },
  console_port: null,
};

function svc(source: string) {
  const runner = { repoRoot: '/repo' };
  const overlay = {
    fleetConfig: vi.fn(() => null),
    planes: vi.fn(),
    bmUplink: vi.fn(() => null),
    zonesMeta: () => [{ name: 'sim-zone', index: 0, bridges: 1 }],
    baremetalConfig: () => null,
  };
  const rendered = { renderDesiredFleetYaml: vi.fn(() => Promise.resolve(source)) };
  return new FleetTopologyService(runner as never, overlay as never, rendered as never, { liveEnv: () => Promise.resolve(null) });
}

describe('FleetTopologyService.previewPlan', () => {
  let dir: string;
  let source: string;

  beforeEach(() => {
    execFileMock.mockReset();
    dir = mkdtempSync(join(tmpdir(), 'lab-preview-'));
    source = join(dir, 'fleet.yml');
    writeFileSync(source, FLEET_YAML);
    vi.stubEnv('LOCAL_FLEET_PATH', source);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('answers 400 with only the schema reasons when the engine rejects the draft', async () => {
    execFileMock.mockImplementation((_c, _a, _o, cb) =>
      cb(
        Object.assign(new Error('Command failed: python -m local.fleet apply --plan --source /tmp/x'), {
          code: 4,
          stdout: '',
          stderr: `${REASONS}\n`,
        }),
      ),
    );
    const err = await svc(source)
      .previewPlan({ nodes: [draftNode] })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err).toHaveProperty('message', REASONS);
  });

  it('keeps any other engine failure a 500', async () => {
    const boom = Object.assign(new Error('Command failed'), { code: 1, stdout: '', stderr: 'Traceback ...' });
    execFileMock.mockImplementation((_c, _a, _o, cb) => cb(boom));
    const err = await svc(source)
      .previewPlan({ nodes: [{ ...draftNode, name: 'cpu-1', bmc: null }] })
      .catch((e: unknown) => e);
    expect(err).toBe(boom);
  });
});
