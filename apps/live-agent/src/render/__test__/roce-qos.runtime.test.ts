// Runs hydra-roce-qos.sh under bash against a fake /sys/class/net and a fake `dcb` on PATH, proving rail
// detection, the dcb calls per rail, and that every read-back mismatch or missing tool fails the unit.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HYDRA_ROCE_QOS_SH } from '../roce/index';

const PFC_OK = 'prio-pfc 0:off 1:off 2:off 3:on 4:off 5:off 6:off 7:off';

const fakeDcb = (bash: string): string => `#!${bash}
echo "$*" >> "$DCB_LOG"
[ "$DCB_FAIL" = "$1 $2" ] && exit 1
case "$1 $2" in
  "app show") echo "$DCB_APP_SHOW" ;;
  "pfc show") echo "$DCB_PFC_SHOW " ;;
esac
`;

// under the 30 s testTimeout, so a hung script fails with its output and not as a test timeout
const SPAWN_TIMEOUT_MS = 20_000;

const BASH = which('bash');
const HOST_TOOLS = ['cat', 'readlink', 'grep', 'tr', 'sed'].map((tool) => ({ tool, path: which(tool) }));

interface FakeNic {
  name: string;
  driver: string;
  linkLayer?: 'Ethernet' | 'InfiniBand';
  bondMember?: boolean;
}

let work: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'roce-qos-rt-'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function which(tool: string): string {
  const r = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf-8' });
  return r.stdout.trim();
}

function runQos(opts: {
  nics: FakeNic[];
  appShow?: string;
  pfcShow?: string;
  withDcb?: boolean;
  dcbFail?: 'app replace' | 'pfc set';
}) {
  const net = join(work, 'sys/class/net');
  mkdirSync(net, { recursive: true });
  for (const nic of opts.nics) {
    const device = join(net, nic.name, 'device');
    mkdirSync(device, { recursive: true });
    mkdirSync(join(work, 'drivers', nic.driver), { recursive: true });
    symlinkSync(join(work, 'drivers', nic.driver), join(device, 'driver'));
    if (nic.linkLayer) {
      const port = join(device, 'infiniband', `${nic.name}_ib`, 'ports/1');
      mkdirSync(port, { recursive: true });
      writeFileSync(join(port, 'link_layer'), `${nic.linkLayer}\n`);
    }
    if (nic.bondMember) mkdirSync(join(net, nic.name, 'bonding_slave'));
  }

  const bin = join(work, 'bin');
  mkdirSync(bin);
  for (const { tool, path } of HOST_TOOLS) symlinkSync(path, join(bin, tool));
  if (opts.withDcb ?? true) writeFileSync(join(bin, 'dcb'), fakeDcb(BASH), { mode: 0o755 });

  expect(HYDRA_ROCE_QOS_SH).toContain('/sys/class/net/*');
  const script = join(work, 'hydra-roce-qos.sh');
  writeFileSync(script, HYDRA_ROCE_QOS_SH.replaceAll('/sys/class/net/*', `${net}/*`), { mode: 0o755 });

  const log = join(work, 'dcb.log');
  writeFileSync(log, '');
  const r = spawnSync(BASH, [script], {
    encoding: 'utf-8',
    timeout: SPAWN_TIMEOUT_MS,
    env: {
      PATH: bin,
      DCB_LOG: log,
      DCB_APP_SHOW: opts.appShow ?? 'dscp-prio AF31:3',
      DCB_PFC_SHOW: opts.pfcShow ?? PFC_OK,
      DCB_FAIL: opts.dcbFail ?? '',
    },
  });
  if (r.error) {
    throw new Error(`hydra-roce-qos.sh did not run to its exit: ${r.error.message}; stderr: ${r.stderr}`, {
      cause: r.error,
    });
  }
  const calls = readFileSync(log, 'utf-8').split('\n').filter(Boolean);
  return { code: r.status, stderr: r.stderr, calls };
}

const RAILS: FakeNic[] = [
  { name: 'enp1s0np0', driver: 'mlx5_core', linkLayer: 'Ethernet' },
  { name: 'enp2s0np0', driver: 'mlx5_core', linkLayer: 'Ethernet' },
];

describe('hydra-roce-qos.sh', () => {
  it('applies DSCP 26 -> prio 3 and PFC on prio 3 to every RoCE rail and nothing else', () => {
    const { code, calls } = runQos({
      nics: [
        ...RAILS,
        { name: 'bond-slave0', driver: 'mlx5_core', linkLayer: 'Ethernet', bondMember: true },
        { name: 'ib0', driver: 'mlx5_core', linkLayer: 'InfiniBand' },
        { name: 'eno1', driver: 'igb' },
        { name: 'enp9s0f0', driver: 'mlx5_core' },
      ],
    });
    expect(code).toBe(0);
    const writes = calls.filter((c) => !c.includes(' show '));
    expect(writes).toEqual(
      RAILS.flatMap((r) => [
        `app replace dev ${r.name} dscp-prio 26:3`,
        `pfc set dev ${r.name} prio-pfc 0:off 1:off 2:off 3:on 4:off 5:off 6:off 7:off`,
      ]),
    );
    expect(calls.filter((c) => c.includes(' show '))).toHaveLength(RAILS.length * 2);
  });

  it.each(['dscp-prio 26:3 48:6', 'dscp-prio af31:3 cs6:6'])('accepts the read-back form %s', (appShow) => {
    expect(runQos({ nics: RAILS, appShow }).code).toBe(0);
  });

  it.each(['app replace', 'pfc set'] as const)('fails when dcb %s fails even if the read-back matches', (dcbFail) => {
    const { code, stderr } = runQos({ nics: RAILS, dcbFail });
    expect(code).not.toBe(0);
    expect(stderr).toContain(`enp1s0np0: dcb ${dcbFail} failed`);
  });

  it('fails when DSCP 26 does not read back as priority 3', () => {
    const { code, stderr } = runQos({ nics: RAILS, appShow: 'dscp-prio AF31:0' });
    expect(code).not.toBe(0);
    expect(stderr).toContain('enp1s0np0: DSCP 26 is not mapped to priority 3');
  });

  it('fails when PFC does not read back as priority 3 only', () => {
    const { code, stderr } = runQos({
      nics: RAILS,
      pfcShow: 'prio-pfc 0:off 1:off 2:off 3:off 4:off 5:off 6:off 7:off',
    });
    expect(code).not.toBe(0);
    expect(stderr).toContain('enp2s0np0: PFC reads back as');
  });

  it('fails instead of skipping when dcb is missing', () => {
    const { code, stderr } = runQos({ nics: RAILS, withDcb: false });
    expect(code).not.toBe(0);
    expect(stderr).toContain('dcb not found');
  });

  it('fails when no RoCE rail is found', () => {
    const { code, stderr, calls } = runQos({ nics: [{ name: 'eno1', driver: 'igb' }] });
    expect(code).not.toBe(0);
    expect(stderr).toContain('no mlx5 Ethernet RDMA rails found');
    expect(calls).toEqual([]);
  });
});
