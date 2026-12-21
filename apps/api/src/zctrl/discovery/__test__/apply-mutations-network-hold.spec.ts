// Proves applyMutations holds or reports the network rows of a device outside commissioning.
// Setup: a mocked transaction with stored interfaces, where the raw IP and NAT lookups return rows set by each test.
import type { LoggerService } from 'src/logger/logger.service';
import type { PrismaClient } from 'src/prisma/prisma.client';
import { describe, expect, it, vi } from 'vitest';
import { applyMutations, type NetworkRowsMode } from '../apply-mutations';
import type { DeviceMutation } from '../collectors/collector.types';

const silentLogger = {
  log: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
  verbose: vi.fn(),
} as unknown as LoggerService;

const DEVICE_ID = 'device-uuid-1';

interface StoredInterface {
  id: string;
  name: string;
  macAddress: string | null;
}

interface FindWhere {
  name?: string;
  macAddress?: { equals: string };
  id?: { not: string };
}

const makeHarness = ({
  interfaces = [],
  ipRows = [],
  natInsideRows = [],
}: {
  interfaces?: StoredInterface[];
  ipRows?: Array<Record<string, unknown>>;
  natInsideRows?: Array<{ id: string }>;
} = {}) => {
  const rows = interfaces.map((row) => ({ ...row }));
  const findFirst = vi.fn(async ({ where }: { where: FindWhere }) => {
    const row = rows.find(
      (r) =>
        (where.name === undefined || r.name === where.name) &&
        (where.macAddress === undefined || r.macAddress?.toLowerCase() === where.macAddress.equals.toLowerCase()) &&
        (where.id === undefined || r.id !== where.id.not),
    );
    return row ? { ...row, type: null, guid: null, linkType: null } : null;
  });
  const update = vi.fn(async ({ where }: { where: { id: string }; data: Record<string, unknown> }) => ({
    id: where.id,
  }));
  const create = vi.fn(async () => ({ id: 'iface-new' }));
  const queryRaw = vi.fn(async (query: { sql: string }) => {
    if (query.sql.includes('WITH scope')) return ipRows;
    if (query.sql.includes('"natInsideId"')) return [];
    return natInsideRows;
  });
  const tx = {
    $queryRaw: queryRaw,
    $executeRaw: vi.fn().mockResolvedValue(0),
    device: { update: vi.fn(), findUnique: vi.fn().mockResolvedValue({ supplierId: 'org-1', zoneId: 'zone-1', zone: null }) },
    interface: { findFirst, update, create },
    ipAddress: { create: vi.fn(), update: vi.fn() },
  };
  const prisma = {
    $transaction: vi.fn(async (cb: (t: typeof tx) => Promise<unknown>) => cb(tx)),
  } as unknown as PrismaClient;
  return { prisma, tx };
};

const run = (
  harness: ReturnType<typeof makeHarness>,
  mutation: DeviceMutation,
  networkRows?: NetworkRowsMode,
) =>
  applyMutations(harness.prisma, DEVICE_ID, mutation, silentLogger, networkRows ? { networkRows } : {});

const newInterface: DeviceMutation = { upserts: { interfaces: [{ name: 'eth9' }] } };
const eth0 = { id: 'iface-0', name: 'eth0', macAddress: 'aa:bb:cc:dd:ee:01' };
const eth1 = { id: 'iface-1', name: 'eth1', macAddress: 'aa:bb:cc:dd:ee:02' };
const reportMac = (macAddress: string | null): DeviceMutation => ({
  upserts: { interfaces: [{ name: 'eth0', macAddress, operstate: 'up' }] },
});

describe('applyMutations network rows', () => {
  it('creates no interface row for a name the device does not have', async () => {
    const harness = makeHarness();
    const result = await run(harness, newInterface, 'hold');

    expect(harness.tx.interface.create).not.toHaveBeenCalled();
    expect(result.issues).toEqual([
      { code: 'NETWORK_ROW_HELD', severity: 'WARN', collector: 'ip_a', detail: expect.stringContaining('interface eth9') },
    ]);
  });

  it('keeps the stored MAC when the report names a different one', async () => {
    const harness = makeHarness({ interfaces: [eth0] });
    const result = await run(harness, reportMac('aa:bb:cc:dd:ee:99'), 'hold');

    const { data } = harness.tx.interface.update.mock.calls[0][0];
    expect(data).not.toHaveProperty('macAddress');
    expect(data.operstate).toBe('up');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].detail).toContain('aa:bb:cc:dd:ee:01');
    expect(result.issues[0].detail).toContain('aa:bb:cc:dd:ee:99');
  });

  it('writes no issue when the report MAC equals the stored MAC in a different case', async () => {
    const harness = makeHarness({ interfaces: [eth0] });
    const result = await run(harness, reportMac('AA:BB:CC:DD:EE:01'), 'hold');

    expect(result.issues).toEqual([]);
  });

  it('writes no issue when the report MAC equals the stored MAC in a different separator form', async () => {
    const harness = makeHarness({ interfaces: [eth0] });
    const result = await run(harness, reportMac('AA-BB-CC-DD-EE-01'), 'hold');

    expect(result.issues).toEqual([]);
  });

  it('keeps the stored MAC when the report gives it the MAC of a sibling interface', async () => {
    const harness = makeHarness({ interfaces: [eth0, eth1] });
    const result = await run(harness, reportMac('aa:bb:cc:dd:ee:02'), 'hold');

    const eth0Update = harness.tx.interface.update.mock.calls.find(([args]) => args.where.id === 'iface-0');
    expect(eth0Update![0].data).not.toHaveProperty('macAddress');
    expect(result.issues.filter((issue) => issue.code === 'NETWORK_ROW_HELD')).toHaveLength(1);
  });

  it('keeps the stored MAC when the report has a null MAC', async () => {
    const harness = makeHarness({ interfaces: [eth0] });
    const result = await run(harness, reportMac(null), 'hold');

    expect(harness.tx.interface.update.mock.calls[0][0].data).not.toHaveProperty('macAddress');
    expect(result.issues).toHaveLength(1);
  });

  it('writes no issue when the report has no MAC key', async () => {
    const harness = makeHarness({ interfaces: [eth0] });
    const result = await run(
      harness,
      { upserts: { interfaces: [{ name: 'eth0', operstate: 'up' }] } },
      'hold',
    );

    expect(harness.tx.interface.update.mock.calls[0][0].data).not.toHaveProperty('macAddress');
    expect(result.issues).toEqual([]);
  });

  it('creates no IP row and records the address', async () => {
    const harness = makeHarness({ interfaces: [eth0] });
    const result = await run(
      harness,
      { upserts: { interfaces: [{ name: 'eth0', ipAddresses: ['10.0.0.5/24'] }] } },
      'hold',
    );

    expect(harness.tx.ipAddress.create).not.toHaveBeenCalled();
    expect(result.upsertCounts['ipAddresses:held']).toBe(1);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].detail).toContain('10.0.0.5/24');
  });

  it('records the addresses of a held new interface and creates no IP row', async () => {
    const harness = makeHarness();
    const result = await run(
      harness,
      { upserts: { interfaces: [{ name: 'eth9', ipAddresses: ['10.0.0.5/24'] }] } },
      'hold',
    );

    expect(harness.tx.interface.create).not.toHaveBeenCalled();
    expect(harness.tx.ipAddress.create).not.toHaveBeenCalled();
    expect(result.upsertCounts['ipAddresses:held']).toBe(1);
    expect(result.issues).toHaveLength(2);
    expect(result.issues[0].detail).toContain('interface eth9');
    expect(result.issues[1].detail).toContain('10.0.0.5/24');
  });

  it('counts an unchanged address as before and records no issue', async () => {
    const harness = makeHarness({
      interfaces: [eth0],
      ipRows: [{ scopeVrfId: null, id: 'ip-1', interfaceId: 'iface-0', deviceId: DEVICE_ID }],
    });
    const result = await run(
      harness,
      { upserts: { interfaces: [{ name: 'eth0', ipAddresses: ['10.0.0.5/24'] }] } },
      'hold',
    );

    expect(result.upsertCounts.ipAddresses).toBe(1);
    expect(result.issues).toEqual([]);
  });

  it('links no NAT row and does not clear stale ones', async () => {
    const harness = makeHarness({ natInsideRows: [{ id: 'ip-inside' }] });
    const result = await run(
      harness,
      {
        upserts: {
          natMappings: [{ outsideAddress: '198.51.100.42', insideAddress: '10.0.0.5' }],
          natMappingsObserved: true,
        },
      },
      'hold',
    );

    expect(harness.tx.ipAddress.create).not.toHaveBeenCalled();
    expect(harness.tx.ipAddress.update).not.toHaveBeenCalled();
    expect(harness.tx.$executeRaw).not.toHaveBeenCalled();
    expect(result.upsertCounts['natMappings:held']).toBe(1);
  });

  it.each([undefined, 'apply' as const])('apply mode is unchanged (%s)', async (mode) => {
    const harness = makeHarness();
    const result = await run(harness, newInterface, mode);

    expect(harness.tx.interface.create).toHaveBeenCalledTimes(1);
    expect(result.issues.filter((issue) => issue.code === 'NETWORK_ROW_HELD')).toEqual([]);
  });

  it('observe: creates the row and records an INFO issue', async () => {
    const harness = makeHarness();
    const result = await run(harness, newInterface, 'observe');

    expect(harness.tx.interface.create).toHaveBeenCalledTimes(1);
    expect(result.issues).toEqual([
      {
        code: 'NETWORK_ROW_HELD',
        severity: 'INFO',
        collector: 'ip_a',
        detail: expect.stringContaining('WOULD REFUSE'),
      },
    ]);
  });

  it('observe: writes the report MAC and records an INFO issue', async () => {
    const harness = makeHarness({ interfaces: [eth0] });
    const result = await run(harness, reportMac('aa:bb:cc:dd:ee:99'), 'observe');

    expect(harness.tx.interface.update.mock.calls[0][0].data.macAddress).toBe('aa:bb:cc:dd:ee:99');
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].severity).toBe('INFO');
  });
});
