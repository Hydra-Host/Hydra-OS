import { Prisma, type PrismaClient, TagObjectType } from '@repo/database';
import { isRecord } from '@repo/utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TAGGABLE_KINDS, visibleAssignments } from '../taggable-kinds';

const ORG = 'org-1';
const rawSql = ([strings, ...values]: unknown[]) => Prisma.sql(strings as TemplateStringsArray, ...values);

describe('visibleAssignments', () => {
  it('ORs one org-scoped clause per taggable kind and binds the org once per clause', () => {
    const sql = visibleAssignments(ORG);
    const text = sql.text.replace(/\s+/g, ' ');
    const kinds = Object.values(TagObjectType);

    expect(text.split(' OR ')).toHaveLength(kinds.length);
    expect(text.match(/\(ta\."objectType" = \$\d+::"TagObjectType" AND ta\."objectId" IN \(/g)).toHaveLength(
      kinds.length,
    );
    expect(sql.values.filter((v) => v === ORG)).toHaveLength(kinds.length);
    expect(sql.values.filter((v) => kinds.includes(v as TagObjectType))).toEqual(kinds);
  });

  it('scopes device kinds by supplier, org kinds by organization, and honours each soft-delete column', () => {
    const text = visibleAssignments(ORG).text.replace(/\s+/g, ' ');

    expect(text).toContain('SELECT id FROM "Device" WHERE "supplierId" = $');
    for (const table of [
      'Interface',
      'ConsolePort',
      'ConsoleServerPort',
      'PowerPort',
      'PowerOutlet',
      'FrontPort',
      'RearPort',
    ]) {
      expect(text).toContain(`FROM "${table}" p JOIN "Device" d ON d.id = p."deviceId" WHERE d."supplierId" = $`);
    }
    expect(text).toContain('SELECT id FROM "Cluster" WHERE "organizationId" = $');
    expect(text).toContain('"dateDeleted" IS NULL');
    for (const table of ['Prefix', 'Vlan', 'Vrf', 'IpAddress', 'Zone', 'IpRange']) {
      expect(text).toContain(`SELECT id FROM "${table}" WHERE "organizationId" = $`);
    }
    expect(text).toContain('SELECT id FROM "Rack" WHERE "organizationId" = $');
    expect(text).toMatch(/SELECT id FROM "Rack" WHERE "organizationId" = \$\d+ AND "deletedAt" IS NULL/);
    expect(text).toContain('SELECT id FROM "Circuit" WHERE "organizationId" = $');
    expect(Object.keys(TAGGABLE_KINDS)).toHaveLength(Object.values(TagObjectType).length);
  });

  it('drops every tenant pin but keeps the soft-delete pins in the admin scope', () => {
    const sql = visibleAssignments(null);
    const text = sql.text.replace(/\s+/g, ' ');

    expect(text).not.toContain('"supplierId" =');
    expect(text).not.toContain('"organizationId" =');
    expect(text).toContain('SELECT id FROM "Device" WHERE "deletedAt" IS NULL');
    expect(text).toContain('WHERE d."deletedAt" IS NULL AND p."deletedAt" IS NULL');
    expect(text).toContain('SELECT id FROM "Cluster" WHERE "dateDeleted" IS NULL');
    expect(text).toContain('SELECT id FROM "Rack" WHERE "deletedAt" IS NULL');
    expect(text).toMatch(/SELECT id FROM "Circuit"(?! WHERE)/);
    expect(sql.values).toEqual(Object.values(TagObjectType));
  });
});

describe('TAGGABLE_KINDS.findVisible', () => {
  const prisma = {
    device: { findMany: vi.fn() },
    interface: { findMany: vi.fn() },
    consolePort: { findMany: vi.fn() },
    cluster: { findMany: vi.fn() },
    vlan: { findMany: vi.fn() },
    rack: { findMany: vi.fn() },
    circuit: { findMany: vi.fn() },
    $queryRaw: vi.fn(),
  };
  const client = prisma as unknown as PrismaClient;

  it('DEVICE rows carry themselves as device context plus their zone, pinned to the supplier', async () => {
    prisma.device.findMany.mockResolvedValue([
      { id: 'dev-1', name: 'leaf-01', role: 'Switch', supplierId: ORG, zone: { id: 'z1', name: 'lab' } },
    ]);

    const rows = await TAGGABLE_KINDS.DEVICE.findVisible(client, ['dev-1'], ORG);

    expect(rows).toEqual([
      {
        id: 'dev-1',
        name: 'leaf-01',
        organizationId: ORG,
        device: { id: 'dev-1', name: 'leaf-01', role: 'Switch' },
        zone: { id: 'z1', name: 'lab' },
      },
    ]);
    expect(prisma.device.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['dev-1'] }, deletedAt: null, supplierId: ORG },
      select: { id: true, name: true, role: true, supplierId: true, zone: { select: { id: true, name: true } } },
    });
  });

  it('INTERFACE rows carry the parent device and drop the supplier pin in the admin scope', async () => {
    prisma.interface.findMany.mockResolvedValue([
      { id: 'if-1', name: 'swp1', device: { id: 'dev-1', name: 'leaf-01', role: 'Switch', supplierId: ORG } },
    ]);

    const rows = await TAGGABLE_KINDS.INTERFACE.findVisible(client, ['if-1'], null);

    expect(rows).toEqual([
      {
        id: 'if-1',
        name: 'swp1',
        organizationId: ORG,
        device: { id: 'dev-1', name: 'leaf-01', role: 'Switch' },
        zone: null,
      },
    ]);
    expect(prisma.interface.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['if-1'] }, deletedAt: null, device: { deletedAt: null } },
      select: { id: true, name: true, device: { select: { id: true, name: true, role: true, supplierId: true } } },
    });
  });

  it('CONSOLE_PORT rows carry the parent device and pin the supplier through it', async () => {
    prisma.consolePort.findMany.mockResolvedValue([
      { id: 'cp-1', name: 'con0', device: { id: 'dev-1', name: 'leaf-01', role: 'Switch', supplierId: ORG } },
    ]);

    const rows = await TAGGABLE_KINDS.CONSOLE_PORT.findVisible(client, ['cp-1'], ORG);

    expect(rows).toEqual([
      {
        id: 'cp-1',
        name: 'con0',
        organizationId: ORG,
        device: { id: 'dev-1', name: 'leaf-01', role: 'Switch' },
        zone: null,
      },
    ]);
    expect(prisma.consolePort.findMany).toHaveBeenCalledWith({
      where: { id: { in: ['cp-1'] }, device: { deletedAt: null, supplierId: ORG } },
      select: { id: true, name: true, device: { select: { id: true, name: true, role: true, supplierId: true } } },
    });
  });

  it('PREFIX rows read the cidr as text and join the zone, pinned to the org', async () => {
    prisma.$queryRaw.mockResolvedValue([
      { id: 'pfx-1', name: '10.0.0.0/24', organizationId: ORG, zoneId: 'z1', zoneName: 'lab' },
      { id: 'pfx-2', name: '10.0.1.0/24', organizationId: ORG, zoneId: null, zoneName: null },
    ]);

    const rows = await TAGGABLE_KINDS.PREFIX.findVisible(client, ['pfx-1', 'pfx-2'], ORG);

    expect(rows.map((row) => row.zone)).toEqual([{ id: 'z1', name: 'lab' }, null]);
    const sql = rawSql(prisma.$queryRaw.mock.calls[0]);
    expect(sql.text.replace(/\s+/g, ' ')).toContain(
      'FROM "Prefix" p LEFT JOIN "Zone" z ON z.id = p."zoneId" WHERE p.id IN ($1,$2) AND p."organizationId" = $3 AND p."deletedAt" IS NULL',
    );
    expect(sql.values).toEqual(['pfx-1', 'pfx-2', ORG]);
  });

  it('PREFIX resolves an empty id list to no rows without querying', async () => {
    prisma.$queryRaw.mockClear();
    await expect(TAGGABLE_KINDS.PREFIX.findVisible(client, [], ORG)).resolves.toEqual([]);
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('IP_RANGE rows name the range by its host bounds and join the zone, pinned to the org', async () => {
    prisma.$queryRaw.mockResolvedValue([
      { id: 'rng-1', start: '10.0.0.10', end: '10.0.0.20', organizationId: ORG, zoneId: 'z1', zoneName: 'lab' },
    ]);

    const rows = await TAGGABLE_KINDS.IP_RANGE.findVisible(client, ['rng-1'], ORG);

    expect(rows).toEqual([
      {
        id: 'rng-1',
        name: '10.0.0.10 – 10.0.0.20',
        organizationId: ORG,
        device: null,
        zone: { id: 'z1', name: 'lab' },
      },
    ]);
    const text = rawSql(prisma.$queryRaw.mock.calls.at(-1)).text.replace(/\s+/g, ' ');
    expect(text).toContain('host(r.start) AS start, host(r."end") AS "end"');
    expect(text).toContain('WHERE r.id IN ($1) AND r."organizationId" = $2 AND r."deletedAt" IS NULL');
  });

  it('RACK rows carry their zone, pinned to the org, and skip soft-deleted racks', async () => {
    prisma.rack.findMany.mockResolvedValue([
      { id: 'rack-1', name: 'A3', organizationId: ORG, zone: { id: 'z1', name: 'lab' } },
    ]);

    const rows = await TAGGABLE_KINDS.RACK.findVisible(client, ['rack-1'], ORG);

    expect(rows).toEqual([
      { id: 'rack-1', name: 'A3', organizationId: ORG, device: null, zone: { id: 'z1', name: 'lab' } },
    ]);
    expect(prisma.rack.findMany.mock.calls[0]![0].where).toEqual({
      id: { in: ['rack-1'] },
      deletedAt: null,
      organizationId: ORG,
    });
  });

  it('CIRCUIT rows are named by their circuit ID', async () => {
    prisma.circuit.findMany.mockResolvedValue([{ id: 'ckt-1', cid: 'ZAYO-123', organizationId: ORG }]);

    const rows = await TAGGABLE_KINDS.CIRCUIT.findVisible(client, ['ckt-1'], ORG);

    expect(rows).toEqual([{ id: 'ckt-1', name: 'ZAYO-123', organizationId: ORG, device: null, zone: null }]);
  });

  it('kinds without context return null device and zone', async () => {
    prisma.vlan.findMany.mockResolvedValue([{ id: 'vlan-1', name: 'mgmt', organizationId: ORG }]);

    const rows = await TAGGABLE_KINDS.VLAN.findVisible(client, ['vlan-1'], ORG);

    expect(rows).toEqual([{ id: 'vlan-1', name: 'mgmt', organizationId: ORG, device: null, zone: null }]);
  });
});

describe('TAGGABLE_KINDS.findVisible and visibleIds', () => {
  const delegates = {
    device: { findMany: vi.fn().mockResolvedValue([]) },
    interface: { findMany: vi.fn().mockResolvedValue([]) },
    consolePort: { findMany: vi.fn().mockResolvedValue([]) },
    consoleServerPort: { findMany: vi.fn().mockResolvedValue([]) },
    powerPort: { findMany: vi.fn().mockResolvedValue([]) },
    powerOutlet: { findMany: vi.fn().mockResolvedValue([]) },
    frontPort: { findMany: vi.fn().mockResolvedValue([]) },
    rearPort: { findMany: vi.fn().mockResolvedValue([]) },
    vlan: { findMany: vi.fn().mockResolvedValue([]) },
    vrf: { findMany: vi.fn().mockResolvedValue([]) },
    ipAddress: { findMany: vi.fn().mockResolvedValue([]) },
    zone: { findMany: vi.fn().mockResolvedValue([]) },
    cluster: { findMany: vi.fn().mockResolvedValue([]) },
    rack: { findMany: vi.fn().mockResolvedValue([]) },
    circuit: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const queryRaw = vi.fn().mockResolvedValue([]);
  const client = { ...delegates, $queryRaw: queryRaw } as unknown as PrismaClient;
  const models = Object.entries(delegates);

  const tableOf = (text: string) => /FROM "(\w+)"/.exec(text)?.[1];
  const sqlPins = (text: string) =>
    [...text.matchAll(/"(\w+)" (= \$\d+|IS NULL)/g)]
      .map(([, column, op]) => `${column} ${op === 'IS NULL' ? op : '='}`)
      .sort();
  const wherePins = (where: Record<string, unknown>): string[] =>
    Object.entries(where)
      .flatMap(([column, value]) => {
        if (value === ORG) return [`${column} =`];
        if (value === null) return [`${column} IS NULL`];
        return column !== 'id' && isRecord(value) ? wherePins(value) : [];
      })
      .sort();

  beforeEach(() => vi.clearAllMocks());

  it.each(Object.values(TagObjectType))('%s pins the same table and columns in both encodings', async (type) => {
    const kind = TAGGABLE_KINDS[type];
    await kind.findVisible(client, ['obj-1'], ORG);
    const visible = kind.visibleIds(ORG).text;

    const raw = queryRaw.mock.calls[0];
    if (raw) {
      const text = rawSql(raw).text;
      expect(tableOf(visible)).toBe(tableOf(text));
      expect(sqlPins(visible)).toEqual(sqlPins(text));
      return;
    }
    const [model, delegate] = models.find(([, d]) => d.findMany.mock.calls.length > 0) ?? [];
    expect(model).toBeDefined();
    expect(tableOf(visible)).toBe(model![0]!.toUpperCase() + model!.slice(1));
    expect(sqlPins(visible)).toEqual(wherePins(delegate!.findMany.mock.calls[0]![0].where));
  });
});
