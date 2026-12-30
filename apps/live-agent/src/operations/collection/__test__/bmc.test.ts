import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../exec', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../exec')>()),
  run: vi.fn(),
}));

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return { ...actual, access: vi.fn() };
});

import { access } from 'node:fs/promises';
import { clearOperationsForTests, getHandler } from '../../../dispatch/registry';
import { CommandAborted, run } from '../../../exec';
import { netmaskToCidr, parseMcInfo, registerBmcCollector } from '../bmc';

const runMock = vi.mocked(run);
const accessMock = vi.mocked(access);
const ctx = {} as never;

interface RunResult {
  stdout: string;
  stderr: string;
  exit_code: number;
  duration_ms: number;
}

function ok(stdout: string): RunResult {
  return { stdout, stderr: '', exit_code: 0, duration_ms: 0 };
}

interface BmcResult {
  bmc: {
    ipv4: string | null;
    mac: string | null;
    ipv6: string | null;
    status?: string;
    firmwareRevision?: string | null;
    manufacturerId?: number | null;
    manufacturerName?: string | null;
    productId?: number | null;
  };
}

const MC_INFO_GENERIC = `Device ID                 : 32
Device Revision           : 1
Firmware Revision         : 3.30
IPMI Version              : 2.0
Manufacturer ID           : 10876
Manufacturer Name         : Super Micro Computer Inc.
Product ID                : 2368 (0x0940)
Product Name              : Unknown (0x940)
Device Available          : yes
Provides Device SDRs      : no
Additional Device Support :
    Sensor Device
Aux Firmware Rev Info     :
    0x00
    0x00
`;

const MC_INFO_DELL = `Device ID                 : 32
Device Revision           : 1
Firmware Revision         : 7.00
IPMI Version              : 2.0
Manufacturer ID           : 674
Manufacturer Name         : DELL Inc
Product ID                : 256 (0x0100)
Product Name              : Unknown (0x100)
Device Available          : yes
Aux Firmware Rev Info     :
    0x00
    0x00
`;

function lanPrint(ipv4: string, netmask: string): string {
  return `IP Address              : ${ipv4}\nMAC Address             : 00:11:22:33:44:55\nSubnet Mask             : ${netmask}\n`;
}

async function collect(ipv4: string, netmask: string, mcInfo?: () => Promise<RunResult>): Promise<BmcResult> {
  runMock.mockImplementation(async (cmd, args) => {
    if (cmd === 'ipmitool' && args?.[0] === 'lan' && args[1] === 'print') {
      return ok(lanPrint(ipv4, netmask));
    }
    if (cmd === 'ipmitool' && args?.[0] === 'mc' && args[1] === 'info' && mcInfo) {
      return mcInfo();
    }
    return ok('');
  });
  const handler = getHandler('collection.bmc')!.handler;
  return (await handler({}, ctx)) as BmcResult;
}

beforeEach(() => {
  runMock.mockReset();
  accessMock.mockReset();
  runMock.mockResolvedValue(ok(''));
  accessMock.mockImplementation(async (path) => {
    if (path === '/dev/ipmi0') return undefined;
    throw new Error('ENOENT');
  });
  clearOperationsForTests();
  registerBmcCollector();
});

describe('netmaskToCidr', () => {
  it('maps valid contiguous masks to their prefix length', () => {
    expect(netmaskToCidr('255.255.255.0')).toBe(24);
    expect(netmaskToCidr('255.255.192.0')).toBe(18);
    expect(netmaskToCidr('0.0.0.0')).toBe(0);
    expect(netmaskToCidr('255.255.255.255')).toBe(32);
  });

  it('returns null for non-contiguous masks', () => {
    expect(netmaskToCidr('255.255.128.128')).toBeNull();
    expect(netmaskToCidr('255.0.255.0')).toBeNull();
    expect(netmaskToCidr('255.255.0.255')).toBeNull();
  });

  it('returns null for malformed masks', () => {
    expect(netmaskToCidr('255.255.255')).toBeNull();
    expect(netmaskToCidr('255.255.255.256')).toBeNull();
    expect(netmaskToCidr('foo')).toBeNull();
    expect(netmaskToCidr('')).toBeNull();
  });
});

describe('collection.bmc', () => {
  it('appends /cidr for a valid netmask', async () => {
    const result = await collect('10.0.0.5', '255.255.255.0');
    expect(result.bmc.ipv4).toBe('10.0.0.5/24');
  });

  it('emits the bare IPv4 for a non-contiguous netmask', async () => {
    const result = await collect('10.0.0.5', '255.255.128.128');
    expect(result.bmc.ipv4).toBe('10.0.0.5');
  });
});

describe('parseMcInfo', () => {
  it('reads the firmware revision, manufacturer and product from a generic BMC', () => {
    expect(parseMcInfo(MC_INFO_GENERIC)).toEqual({
      firmwareRevision: '3.30',
      manufacturerId: 10876,
      manufacturerName: 'Super Micro Computer Inc.',
      productId: 2368,
    });
  });

  it('reads the fields of a second vendor BMC', () => {
    expect(parseMcInfo(MC_INFO_DELL)).toEqual({
      firmwareRevision: '7.00',
      manufacturerId: 674,
      manufacturerName: 'DELL Inc',
      productId: 256,
    });
  });

  it('keeps the manufacturer id when ipmitool could not resolve the name', () => {
    const text = MC_INFO_GENERIC.replace('Manufacturer ID           : 10876', 'Manufacturer ID           : 674').replace(
      'Super Micro Computer Inc.',
      'Unknown (0x2A2)',
    );
    expect(parseMcInfo(text)).toMatchObject({ manufacturerId: 674, manufacturerName: 'Unknown (0x2A2)' });
  });

  it('returns nulls for text without the fields', () => {
    expect(parseMcInfo('Error: Unable to open /dev/ipmi0')).toEqual({
      firmwareRevision: null,
      manufacturerId: null,
      manufacturerName: null,
      productId: null,
    });
  });
});

describe('collection.bmc firmware revision', () => {
  it('reports the in-band firmware revision of a generic BMC', async () => {
    const result = await collect('10.0.0.5', '255.255.255.0', async () => ok(MC_INFO_GENERIC));
    expect(result.bmc).toMatchObject({
      ipv4: '10.0.0.5/24',
      firmwareRevision: '3.30',
      manufacturerId: 10876,
      manufacturerName: 'Super Micro Computer Inc.',
      productId: 2368,
    });
  });

  it('reports the in-band firmware revision of a second vendor BMC', async () => {
    const result = await collect('10.0.0.5', '255.255.255.0', async () => ok(MC_INFO_DELL));
    expect(result.bmc).toMatchObject({
      firmwareRevision: '7.00',
      manufacturerId: 674,
      manufacturerName: 'DELL Inc',
      productId: 256,
    });
  });

  it('runs mc info with a 30 s timeout', async () => {
    await collect('10.0.0.5', '255.255.255.0', async () => ok(MC_INFO_DELL));
    expect(runMock).toHaveBeenCalledWith('ipmitool', ['mc', 'info'], { timeout_ms: 30_000 });
  });

  it('keeps the address fields and nulls the revision fields when mc info throws', async () => {
    const result = await collect('10.0.0.5', '255.255.255.0', async () => {
      throw new Error('mc info failed');
    });
    expect(result.bmc.status).toBeUndefined();
    expect(result.bmc).toMatchObject({
      ipv4: '10.0.0.5/24',
      mac: '00:11:22:33:44:55',
      firmwareRevision: null,
      manufacturerId: null,
      manufacturerName: null,
      productId: null,
    });
  });

  it('nulls the revision fields when mc info exits non-zero', async () => {
    const result = await collect('10.0.0.5', '255.255.255.0', async () => ({
      stdout: MC_INFO_DELL,
      stderr: 'Get Device ID command failed',
      exit_code: 1,
      duration_ms: 0,
    }));
    expect(result.bmc.ipv4).toBe('10.0.0.5/24');
    expect(result.bmc.firmwareRevision).toBeNull();
  });

  it('propagates CommandAborted from mc info', async () => {
    await expect(
      collect('10.0.0.5', '255.255.255.0', async () => {
        throw new CommandAborted('ipmitool mc info');
      }),
    ).rejects.toBeInstanceOf(CommandAborted);
  });

  it('leaves the no_device result without revision fields', async () => {
    accessMock.mockImplementation(async () => {
      throw new Error('ENOENT');
    });
    const handler = getHandler('collection.bmc')!.handler;
    const result = (await handler({}, ctx)) as BmcResult;
    expect(result.bmc).toEqual({ status: 'no_device', ipv4: null, mac: null, ipv6: null });
  });
});
