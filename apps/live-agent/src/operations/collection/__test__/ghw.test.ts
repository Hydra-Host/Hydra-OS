import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../exec', () => ({
  run: vi.fn(),
}));

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return { ...actual, access: vi.fn(), readFile: vi.fn() };
});

import { access, readFile } from 'node:fs/promises';
import { clearOperationsForTests, getHandler } from '../../../dispatch/registry';
import { run } from '../../../exec';
import { registerGhwCollector } from '../ghw';

const runMock = vi.mocked(run);
const accessMock = vi.mocked(access);
const readFileMock = vi.mocked(readFile);
const ctx = {} as never;

interface GhwDisk {
  name: string;
  size_bytes: number;
}

function scriptGhwc(disks: GhwDisk[]): void {
  runMock.mockImplementation(async (_cmd, args) => {
    const fact = args?.[0];
    const payload =
      fact === 'block' ? { block: { total_size_bytes: disks.reduce((s, d) => s + d.size_bytes, 0), disks } } : {};
    return { stdout: JSON.stringify(payload), stderr: '', exit_code: 0, duration_ms: 0 };
  });
}

function scriptHidden(hidden: Record<string, string>): void {
  readFileMock.mockImplementation(async (path) => {
    const match = /^\/sys\/block\/(.+)\/hidden$/.exec(String(path));
    const value = match ? hidden[match[1]!] : undefined;
    if (value === undefined) throw new Error(`ENOENT: ${String(path)}`);
    return value;
  });
}

async function collectBlock(): Promise<{ total_size_bytes: number; disks: GhwDisk[] }> {
  const handler = getHandler('collection.ghw')!.handler;
  const result = (await handler({}, ctx)) as { ghw_block: { block: { total_size_bytes: number; disks: GhwDisk[] } } };
  return result.ghw_block.block;
}

beforeEach(() => {
  runMock.mockReset();
  accessMock.mockReset();
  readFileMock.mockReset();
  accessMock.mockResolvedValue(undefined);
  clearOperationsForTests();
  registerGhwCollector();
});

describe('collection.ghw without ghwc', () => {
  it('returns null for every ghw_* field instead of throwing', async () => {
    accessMock.mockRejectedValue(new Error('ENOENT'));

    const result = await getHandler('collection.ghw')!.handler({}, ctx);

    expect(result).toEqual({
      ghw_baseboard: null,
      ghw_bios: null,
      ghw_block: null,
      ghw_chassis: null,
      ghw_cpu: null,
      ghw_gpu: null,
      ghw_memory: null,
      ghw_net: null,
      ghw_pci: null,
      ghw_product: null,
    });
    expect(runMock).not.toHaveBeenCalled();
  });
});

describe('collection.ghw block fact', () => {
  it('drops hidden multipath siblings and recomputes the capacity total, which double-counted them', async () => {
    scriptGhwc([
      { name: 'nvme2n1', size_bytes: 1_000 },
      { name: 'nvme2c2n1', size_bytes: 1_000 },
      { name: 'sda', size_bytes: 500 },
    ]);
    scriptHidden({ nvme2n1: '0\n', nvme2c2n1: '1\n', sda: '0\n' });

    const block = await collectBlock();

    expect(block.disks.map((d) => d.name)).toEqual(['nvme2n1', 'sda']);
    expect(block.total_size_bytes).toBe(1_500);
  });

  it('falls back to the nvmeXcYnZ name shape when sysfs has no hidden attr', async () => {
    scriptGhwc([
      { name: 'nvme0n1', size_bytes: 1_000 },
      { name: 'nvme0c0n1', size_bytes: 1_000 },
    ]);
    scriptHidden({});

    const block = await collectBlock();

    expect(block.disks.map((d) => d.name)).toEqual(['nvme0n1']);
  });

  it('keeps every disk when none is hidden', async () => {
    const disks = [
      { name: 'nvme0n1', size_bytes: 1_000 },
      { name: 'sda', size_bytes: 500 },
    ];
    scriptGhwc(disks);
    scriptHidden({ nvme0n1: '0', sda: '0' });

    const block = await collectBlock();

    expect(block.disks).toEqual(disks);
    expect(block.total_size_bytes).toBe(1_500);
  });
});

// ghwc cpu output from a QCT S74G GH200 (72-core Grace), cores trimmed
const ARM_GHWC_CPU = {
  cpu: {
    total_cores: 72,
    total_threads: 72,
    processors: [{ id: 36, total_cores: 72, total_threads: 72, vendor: 'ARM', model: '', capabilities: ['fp', 'asimd'] }],
  },
};

const ARM_LSCPU = [
  'Architecture:                aarch64',
  'CPU(s):                      72',
  'Vendor ID:                   ARM',
  '  Model name:                Neoverse-V2',
  '    Model:                   0',
  '    Thread(s) per core:      1',
].join('\n');

function scriptCpu(ghwcCpu: unknown, lscpu: () => Promise<{ stdout: string; exit_code: number }>): void {
  runMock.mockImplementation(async (cmd, args) => {
    if (cmd === 'lscpu') return { stderr: '', duration_ms: 0, ...(await lscpu()) };
    const payload = args?.[0] === 'cpu' ? ghwcCpu : {};
    return { stdout: JSON.stringify(payload), stderr: '', exit_code: 0, duration_ms: 0 };
  });
}

async function collectProcessorModels(): Promise<string[]> {
  const handler = getHandler('collection.ghw')!.handler;
  const result = (await handler({}, ctx)) as { ghw_cpu: { cpu: { processors: { model: string }[] } } };
  return result.ghw_cpu.cpu.processors.map((p) => p.model);
}

// the hub stores no cpu row for a processor without a model, so an empty one loses the whole cpu inventory
describe('collection.ghw cpu fact', () => {
  it('names an arm64 processor from lscpu when ghwc leaves the model empty', async () => {
    scriptCpu(ARM_GHWC_CPU, async () => ({ stdout: ARM_LSCPU, exit_code: 0 }));

    expect(await collectProcessorModels()).toEqual(['Neoverse-V2']);
  });

  it('keeps the model ghwc reported and does not run lscpu', async () => {
    const x86 = { cpu: { processors: [{ id: 0, vendor: 'AuthenticAMD', model: 'AMD EPYC 9354 32-Core Processor' }] } };
    scriptCpu(x86, async () => ({ stdout: ARM_LSCPU, exit_code: 0 }));

    expect(await collectProcessorModels()).toEqual(['AMD EPYC 9354 32-Core Processor']);
    expect(runMock.mock.calls.some(([cmd]) => cmd === 'lscpu')).toBe(false);
  });

  it.each([
    ['exits non-zero', async () => ({ stdout: '', exit_code: 1 })],
    ['has no model name', async () => ({ stdout: 'Architecture: aarch64', exit_code: 0 })],
    ['throws', async () => Promise.reject(new Error('spawn lscpu ENOENT'))],
  ])('still reports the cpu fact when lscpu %s', async (_case, lscpu) => {
    scriptCpu(ARM_GHWC_CPU, lscpu);

    expect(await collectProcessorModels()).toEqual(['']);
  });
});
